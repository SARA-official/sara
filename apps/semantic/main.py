from __future__ import annotations

import math
import os
import re
import uuid
from statistics import mean
from typing import Any

import time
from contextlib import asynccontextmanager

import numpy as np
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel

JOB_STORE: dict[str, dict[str, Any]] = {}
MODEL_STORE: dict[str, dict[str, Any]] = {}
EMBEDDER_CACHE: dict[str, Any] = {}
SPACY_CACHE: dict[str, Any] = {}

# Startup preload result, surfaced by /health so a cold or failed preload is never invisible.
PRELOAD_STATE: dict[str, Any] = {
    'attempted': False,
    'loaded': False,
    'model': None,
    'duration_ms': None,
    'error': None,
}


def preload_default_embedding_model() -> None:
    """Load the default embedding model once, at startup.

    Without this the FIRST embedding request pays the model load — measured at 56 s on the
    shared dev VPS on 2026-08-09, against a 15 s client timeout (D5,
    docs/email-inbound/plans/decision-record.md). Uvicorn binds the socket before startup
    completes, so callers queue instead of racing a cold load.

    Set EMAIL_GATE_SEMANTIC_PRELOAD=0 to skip (fast start for local work that never embeds).
    A failed preload is recorded and does not stop the service: the lazy path in
    get_sentence_transformer still applies and reports its own 503.
    """
    if os.getenv('EMAIL_GATE_SEMANTIC_PRELOAD', '1').strip().lower() in {'0', 'false', 'no', 'off'}:
        return
    model_name = os.getenv('EMAIL_GATE_SEMANTIC_DEFAULT_MODEL', 'BAAI/bge-small-en-v1.5')
    PRELOAD_STATE['attempted'] = True
    PRELOAD_STATE['model'] = model_name
    started = time.monotonic()
    try:
        model = get_sentence_transformer(model_name)
        # Encode once: the first encode initialises tokenizer/pooling buffers, not just weights.
        model.encode(['warmup'], normalize_embeddings=True)
        PRELOAD_STATE['loaded'] = True
    except Exception as exc:  # noqa: BLE001 - startup must not fail on a model problem
        PRELOAD_STATE['error'] = str(exc)
    finally:
        PRELOAD_STATE['duration_ms'] = int((time.monotonic() - started) * 1000)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    preload_default_embedding_model()
    yield


app = FastAPI(title='SARA Email Semantic Service', version='0.2.0', lifespan=lifespan)


def get_sentence_transformer(model_name: str):
    # Lane B ships an empty embedding_model until a user configures one; an empty
    # string must mean "the default", never SentenceTransformer('') — that builds a
    # tokenizer-less model and every embed call dies with a 500.
    if not model_name or not model_name.strip():
        model_name = os.getenv('EMAIL_GATE_SEMANTIC_DEFAULT_MODEL', 'BAAI/bge-small-en-v1.5')
    if model_name not in EMBEDDER_CACHE:
        try:
            from sentence_transformers import SentenceTransformer
        except Exception as exc:
            raise HTTPException(status_code=503, detail=f'sentence-transformers unavailable: {exc}')
        EMBEDDER_CACHE[model_name] = SentenceTransformer(model_name, device='cpu')
    return EMBEDDER_CACHE[model_name]


def get_spacy_model(model_name: str):
    if model_name not in SPACY_CACHE:
        try:
            import spacy
        except Exception as exc:
            raise HTTPException(status_code=503, detail=f'spacy unavailable: {exc}')
        try:
            SPACY_CACHE[model_name] = spacy.load(model_name, disable=['ner', 'textcat'])
        except Exception as exc:
            raise HTTPException(status_code=503, detail=f'spacy model {model_name} unavailable: {exc}')
    return SPACY_CACHE[model_name]


def resolve_embedding_model(settings: dict[str, Any]) -> str:
    model_name = str(settings.get('topic_model_name') or '')
    if 'bge-base' in model_name:
        return 'BAAI/bge-base-en-v1.5'
    return os.getenv('EMAIL_GATE_SEMANTIC_DEFAULT_MODEL', 'BAAI/bge-small-en-v1.5')


def quantile(values: list[float], q: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    if len(ordered) == 1:
        return float(ordered[0])
    index = (len(ordered) - 1) * q
    low = math.floor(index)
    high = math.ceil(index)
    if low == high:
        return float(ordered[low])
    weight = index - low
    return float(ordered[low] * (1 - weight) + ordered[high] * weight)


def cosine_similarity(a: np.ndarray, b: np.ndarray) -> float:
    denom = np.linalg.norm(a) * np.linalg.norm(b)
    if denom == 0:
        return 0.0
    return float(np.dot(a, b) / denom)




def patch_sklearn_check_array():
    import inspect
    from sklearn.utils import validation as sk_validation

    original = sk_validation.check_array
    parameters = inspect.signature(original).parameters
    if 'force_all_finite' in parameters and 'ensure_all_finite' in parameters:
        return

    if 'force_all_finite' in parameters:
        def compat_check_array(*args, force_all_finite=None, ensure_all_finite=None, **kwargs):
            effective = force_all_finite if force_all_finite is not None else ensure_all_finite
            if effective is None:
                return original(*args, **kwargs)
            return original(*args, force_all_finite=effective, **kwargs)
    else:
        def compat_check_array(*args, force_all_finite=None, ensure_all_finite=None, **kwargs):
            effective = ensure_all_finite if ensure_all_finite is not None else force_all_finite
            if effective is None:
                return original(*args, **kwargs)
            return original(*args, ensure_all_finite=effective, **kwargs)

    sk_validation.check_array = compat_check_array
    try:
        import sklearn.utils
        sklearn.utils.check_array = compat_check_array
    except Exception:
        pass

def preprocess_text(text: str, language: str, settings: dict[str, Any]) -> str:
    text = re.sub(r'[\u200b-\u200f\u202a-\u202e\u2060\ufeff]', ' ', text)
    text = re.sub(r'[\u00a0\u00ad]+', ' ', text)
    text = re.sub(r'https?://\S+', ' URL ', text)
    text = re.sub(r'www\.\S+', ' URL ', text)
    text = re.sub(r'\b[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}\b', ' EMAIL ', text)
    text = re.sub(r'\+?\d[\d\s()./-]{6,}\d', ' PHONE ', text)
    text = re.sub(r'<[^>]+>', ' ', text)
    lines = []
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        lowered = line.lower()
        if lowered.startswith('>'):
            continue
        if re.match(r'^(on .+ wrote:|am .+ schrieb .+:)$', lowered):
            continue
        if any(
            marker in lowered
            for marker in [
                'unsubscribe',
                'manage preferences',
                'view in browser',
                'privacy policy',
                'terms of service',
            ]
        ):
            continue
        if len(re.sub(r'[\W_]+', '', line, flags=re.UNICODE)) < 3:
            continue
        lines.append(line)
    text = '\n'.join(lines)
    text = re.sub(r'\b(ref?|fw|fwd|aw|wg):\s*', ' ', text, flags=re.IGNORECASE)
    text = re.sub(r'\s+', ' ', text).strip()

    language_mode = str(settings.get('language_mode') or 'segmented')
    configured_model = str(settings.get('spacy_model') or 'en_core_web_sm')
    model_name = configured_model
    if language_mode == 'segmented':
        if language == 'de':
            model_name = 'de_core_news_sm'
        elif language == 'en':
            model_name = 'en_core_web_sm'
    nlp = get_spacy_model(model_name)
    doc = nlp(text)
    lemmas = []
    for token in doc:
        if token.is_space or token.is_punct:
            continue
        lemma = token.lemma_.strip().lower()
        if not lemma:
            continue
        if len(lemma) == 1 and not lemma.isalpha():
            continue
        lemmas.append(lemma)
    normalized = ' '.join(lemmas)
    if normalized.strip():
        return normalized
    return re.sub(r'\s+', ' ', text).strip()


class EmbedRequest(BaseModel):
    model: str
    texts: list[str]


class TopicPreviewRequest(BaseModel):
    documents: list[dict[str, Any]]
    config: dict[str, Any]


class TopicTrainRequest(BaseModel):
    tenant_id: str
    version_key: str
    settings: dict[str, Any]
    documents: list[dict[str, Any]]


class TopicValidateRequest(BaseModel):
    model_id: str
    version_key: str


@app.get('/health')
def health():
    return {
        'ok': True,
        'service': 'email-gate-semantic',
        'models': {
            'default_embedding_model': os.getenv('EMAIL_GATE_SEMANTIC_DEFAULT_MODEL', 'BAAI/bge-small-en-v1.5'),
            'topic_provider': 'bertopic',
        },
        'preload': dict(PRELOAD_STATE),
    }


@app.get('/models')
def models():
    return {
        'embedding_models': [
            'BAAI/bge-small-en-v1.5',
            'BAAI/bge-base-en-v1.5',
        ],
        'topic_provider': 'bertopic',
        'spacy_models': ['en_core_web_sm', 'de_core_news_sm'],
    }


@app.post('/embeddings/email')
def embed_email(payload: EmbedRequest):
    model = get_sentence_transformer(payload.model)
    embeddings = model.encode(payload.texts, normalize_embeddings=True)
    if hasattr(embeddings, 'tolist'):
        embeddings = embeddings.tolist()
    return {
        'provider': 'sentence_transformers',
        'model': payload.model,
        'version': 'local-v1',
        'dimensions': len(embeddings[0]) if embeddings else 0,
        'embeddings': embeddings,
    }


@app.post('/embeddings/hat-prototype')
def embed_hat_prototype(payload: EmbedRequest):
    return embed_email(payload)


@app.post('/topics/corpus-preview')
def topics_corpus_preview(payload: TopicPreviewRequest):
    text_lengths = [int(doc.get('text_length') or 0) for doc in payload.documents]
    duplicate_count = sum(1 for doc in payload.documents if doc.get('dedup_status') in {'duplicate', 'near_duplicate'})
    language_buckets: dict[str, int] = {}
    for doc in payload.documents:
        language = str(doc.get('language') or 'unknown')
        language_buckets[language] = language_buckets.get(language, 0) + 1
    return {
        'service_status': 'ok',
        'document_count': len(payload.documents),
        'mean_text_length': round(float(np.mean(text_lengths)) if text_lengths else 0.0, 2),
        'duplicate_ratio': round((duplicate_count / len(payload.documents)) if payload.documents else 0.0, 4),
        'language_buckets': language_buckets,
    }


@app.post('/topics/train')
def topics_train(payload: TopicTrainRequest):
    if len(payload.documents) < 5:
        raise HTTPException(status_code=400, detail='Need at least 5 eligible documents for Lane C training')

    try:
        patch_sklearn_check_array()
        from bertopic import BERTopic
        from bertopic.dimensionality import BaseDimensionalityReduction
        from bertopic.vectorizers import ClassTfidfTransformer
        from hdbscan import HDBSCAN
        from sklearn.feature_extraction.text import CountVectorizer
        from umap import UMAP
    except Exception as exc:
        raise HTTPException(status_code=503, detail=f'Lane C stack unavailable: {exc}')

    embedding_model_name = resolve_embedding_model(payload.settings)
    embedder = get_sentence_transformer(embedding_model_name)
    texts = [str(doc.get('text') or '').strip() for doc in payload.documents]
    languages = [str(doc.get('language') or 'unknown') for doc in payload.documents]
    subjects = [str(doc.get('subject') or '(no subject)') for doc in payload.documents]
    email_ids = [str(doc.get('email_id') or '') for doc in payload.documents]
    processed_docs = [preprocess_text(text, languages[index], payload.settings) for index, text in enumerate(texts)]
    embeddings = np.asarray(embedder.encode(processed_docs, normalize_embeddings=True))

    n_docs = len(processed_docs)
    n_neighbors = max(2, min(15, n_docs - 1))
    n_components = max(2, min(5, n_docs - 1))
    min_cluster_size = max(3, min(12, max(3, n_docs // 12)))
    vectorizer_config = {
        'ngram_range': (1, 1),
        'min_df': 2,
        'max_df': 0.95,
        'token_pattern': r'(?u)\b[a-zA-Z][a-zA-Z0-9_-]{1,}\b',
    }
    relaxed_vectorizer_config = {
        'ngram_range': (1, 1),
        'min_df': 1,
        'max_df': 1.0,
        'token_pattern': r'(?u)\b[a-zA-Z][a-zA-Z0-9_-]{1,}\b',
    }

    def build_vectorizer(config: dict[str, Any]):
        return CountVectorizer(
            ngram_range=config['ngram_range'],
            min_df=config['min_df'],
            max_df=config['max_df'],
            token_pattern=config['token_pattern'],
            lowercase=False,
        )

    active_vectorizer_config = dict(vectorizer_config)
    vectorizer_model = build_vectorizer(active_vectorizer_config)
    ctfidf_model = ClassTfidfTransformer(reduce_frequent_words=True, bm25_weighting=False)

    hdbscan_model = HDBSCAN(
        min_cluster_size=min_cluster_size,
        metric='euclidean',
        cluster_selection_method='eom',
        prediction_data=False,
    )
    reduction_mode = 'umap'

    try:
        umap_model = UMAP(
            n_neighbors=n_neighbors,
            n_components=n_components,
            min_dist=0.0,
            metric='cosine',
            random_state=42,
            init='random',
        )
        topic_model = BERTopic(
            embedding_model=None,
            umap_model=umap_model,
            hdbscan_model=hdbscan_model,
            vectorizer_model=vectorizer_model,
            ctfidf_model=ctfidf_model,
            calculate_probabilities=False,
            verbose=False,
        )
        topics, _ = topic_model.fit_transform(processed_docs, embeddings)
    except ValueError as exc:
        if 'max_df corresponds to < documents than min_df' not in str(exc):
            raise
        active_vectorizer_config = dict(relaxed_vectorizer_config)
        vectorizer_model = build_vectorizer(active_vectorizer_config)
        topic_model = BERTopic(
            embedding_model=None,
            umap_model=umap_model,
            hdbscan_model=hdbscan_model,
            vectorizer_model=vectorizer_model,
            ctfidf_model=ctfidf_model,
            calculate_probabilities=False,
            verbose=False,
        )
        topics, _ = topic_model.fit_transform(processed_docs, embeddings)
    except TypeError as exc:
        if 'check_array' not in str(exc):
            raise
        reduction_mode = 'identity_fallback'
        vectorizer_model = build_vectorizer(active_vectorizer_config)
        topic_model = BERTopic(
            embedding_model=None,
            umap_model=BaseDimensionalityReduction(),
            hdbscan_model=hdbscan_model,
            vectorizer_model=vectorizer_model,
            ctfidf_model=ctfidf_model,
            calculate_probabilities=False,
            verbose=False,
        )
        try:
            topics, _ = topic_model.fit_transform(processed_docs, embeddings)
        except ValueError as inner_exc:
            if 'max_df corresponds to < documents than min_df' not in str(inner_exc):
                raise
            active_vectorizer_config = dict(relaxed_vectorizer_config)
            vectorizer_model = build_vectorizer(active_vectorizer_config)
            topic_model = BERTopic(
                embedding_model=None,
                umap_model=BaseDimensionalityReduction(),
                hdbscan_model=hdbscan_model,
                vectorizer_model=vectorizer_model,
                ctfidf_model=ctfidf_model,
                calculate_probabilities=False,
                verbose=False,
            )
            topics, _ = topic_model.fit_transform(processed_docs, embeddings)

    topic_info = topic_model.get_topic_info()
    cluster_rows = []
    point_rows = []
    assigned_doc_count = 0
    if reduction_mode == 'umap':
        try:
            reduced_points = topic_model.umap_model.transform(embeddings)
        except Exception:
            reduced_points = embeddings[:, :2]
    else:
        reduced_points = embeddings[:, :2]
    if reduced_points.shape[1] < 2:
        reduced_points = np.pad(reduced_points, ((0, 0), (0, 2 - reduced_points.shape[1])), mode='constant')
    for topic_id in sorted({topic for topic in topics if topic >= 0}):
        indices = [idx for idx, value in enumerate(topics) if value == topic_id]
        if not indices:
            continue
        assigned_doc_count += len(indices)
        topic_embeddings = embeddings[indices]
        centroid = topic_embeddings.mean(axis=0)
        norm = np.linalg.norm(centroid)
        if norm > 0:
            centroid = centroid / norm
        similarities = [cosine_similarity(vector, centroid) for vector in topic_embeddings]
        keywords = topic_model.get_topic(topic_id) or []
        label_row = topic_info.loc[topic_info['Topic'] == topic_id]
        label = None
        if not label_row.empty:
            label = str(label_row.iloc[0].get('Name') or '').strip() or None
        if label is None and keywords:
            label = ', '.join(keyword for keyword, _score in keywords[:3])

        cluster_uuid = str(uuid.uuid5(uuid.NAMESPACE_URL, f"{payload.version_key}:{topic_id}"))
        cluster_rows.append(
            {
                'topic_id': int(topic_id),
                'cluster_key': f'topic_{topic_id}',
                'cluster_uuid': cluster_uuid,
                'label': label,
                'keywords': [{'term': term, 'weight': float(score)} for term, score in keywords[:10]],
                'top_terms_raw': [term for term, _score in keywords[:10]],
                'doc_count': len(indices),
                'similarity_p10': round(quantile(similarities, 0.10), 4),
                'similarity_p50': round(quantile(similarities, 0.50), 4),
                'similarity_p90': round(quantile(similarities, 0.90), 4),
                'centroid_embedding': centroid.tolist(),
                'representative_subjects': [subjects[idx] for idx in indices[:5]],
                'email_ids': [email_ids[idx] for idx in indices],
            }
        )

    for idx, topic_id in enumerate(topics):
        cluster_uuid = None if topic_id < 0 else str(uuid.uuid5(uuid.NAMESPACE_URL, f"{payload.version_key}:{topic_id}"))
        point_rows.append(
            {
                'email_id': email_ids[idx],
                'subject': subjects[idx],
                'language': languages[idx],
                'topic_id': int(topic_id),
                'cluster_uuid': cluster_uuid,
                'is_outlier': topic_id < 0,
                'x': round(float(reduced_points[idx][0]), 6),
                'y': round(float(reduced_points[idx][1]), 6),
            }
        )

    outlier_count = len([topic for topic in topics if topic == -1])
    validation = {
        'validation_status': 'ok' if cluster_rows else 'failed',
        'topic_count': len(cluster_rows),
        'assigned_doc_count': assigned_doc_count,
        'outlier_doc_count': outlier_count,
        'outlier_ratio': round(outlier_count / n_docs, 4) if n_docs else 0.0,
        'mean_cluster_size': round(mean([row['doc_count'] for row in cluster_rows]), 2) if cluster_rows else 0.0,
        'embedding_model': embedding_model_name,
        'spacy_model': str(payload.settings.get('spacy_model') or 'en_core_web_sm'),
        'language_mode': str(payload.settings.get('language_mode') or 'segmented'),
        'reduction_mode': reduction_mode,
        'vectorizer_config': {
            'ngram_range': list(active_vectorizer_config['ngram_range']),
            'min_df': active_vectorizer_config['min_df'],
            'max_df': active_vectorizer_config['max_df'],
            'reduce_frequent_words': True,
            'bm25_weighting': False,
        },
        'inspection_point_count': len(point_rows),
    }

    job_id = str(uuid.uuid4())
    model_id = str(uuid.uuid4())
    JOB_STORE[job_id] = {
        'job_id': job_id,
        'status': 'complete' if cluster_rows else 'failed',
        'version_key': payload.version_key,
        'tenant_id': payload.tenant_id,
        'model_id': model_id,
        'validation': validation,
    }
    MODEL_STORE[model_id] = {
        'model_id': model_id,
        'version_key': payload.version_key,
        'status': 'validated' if cluster_rows else 'failed',
        'metadata': {
            'provider': 'bertopic',
            'settings': payload.settings,
            'embedding_model': embedding_model_name,
            'vectorizer_config': validation['vectorizer_config'],
        },
        'clusters': cluster_rows,
        'validation': validation,
    }

    return {
        'job_id': job_id,
        'model_id': model_id,
        'status': 'complete' if cluster_rows else 'failed',
        'model_name': payload.settings.get('topic_model_name') or 'bertopic-bge-small-v1',
        'metadata': MODEL_STORE[model_id]['metadata'],
        'validation': validation,
        'clusters': cluster_rows,
        'points': point_rows,
    }


@app.post('/topics/validate')
def topics_validate(payload: TopicValidateRequest):
    model = MODEL_STORE.get(payload.model_id)
    if not model:
        raise HTTPException(status_code=404, detail='Unknown model')
    validation = model.get('validation') or {'validation_status': 'failed'}
    return {
        **validation,
        'model_id': payload.model_id,
        'version_key': payload.version_key,
    }


@app.get('/topics/jobs/{job_id}')
def topic_job(job_id: str):
    if job_id not in JOB_STORE:
        raise HTTPException(status_code=404, detail='Unknown job')
    return JOB_STORE[job_id]


@app.get('/topics/models/{model_id}')
def topic_model(model_id: str):
    if model_id not in MODEL_STORE:
        raise HTTPException(status_code=404, detail='Unknown model')
    return MODEL_STORE[model_id]
