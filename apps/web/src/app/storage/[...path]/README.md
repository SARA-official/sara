# Storage proxy

The canonical `/storage/[...path]` route proxies Storage reads and Core-issued signed asset uploads.

Existing GET/object HEAD reads retain their configured-origin selection and legacy local fallback.
Signed uploads use exactly one explicitly configured, non-self HTTP(S) Storage origin. They never use
an implicit local fallback, retry another backend, or follow redirects.

Supported upload requests are signed object PUT (`v1/object/upload/sign/<bucket>/<object>?token=...`),
signed TUS POST (`v1/upload/resumable/sign`), and signed TUS PATCH/HEAD on one resource below that path.
The route streams request bodies and forwards only the signed credential and required protocol/content
headers. Cookies, session Authorization, API keys and ambient service credentials are never forwarded.
Storage verifies the Core-issued token or signature against the target object.

TUS response headers reach the browser. Resource Locations are restricted to signed TUS resources and
normalized to the current public origin under `/storage/v1/upload/resumable/sign/`, including Storage
1.11.2's default internal `/upload/resumable/sign/` Location form. Redirects and unrelated Locations fail
closed without replaying credentials or upload bytes.

`route.test.ts` covers traversal containment; `storage-proxy.test.ts` covers existing read destination
selection plus signed upload methods, streaming, credential headers, resource Locations and failure
without backend fallback. The upload cases are source-added for post-Demo validation.
