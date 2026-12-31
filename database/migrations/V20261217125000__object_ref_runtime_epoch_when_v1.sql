-- Match the object_ref branch of runtime_configuration_epoch_user_relevant_v1
-- before the trigger function serializes either row. A type change can remove a subject.
DROP TRIGGER runtime_configuration_epoch_user_v1 ON public.object_ref;

CREATE TRIGGER runtime_configuration_epoch_user_insert_v1
  AFTER INSERT ON public.object_ref
  FOR EACH ROW WHEN (NEW.object_type IN ('user', 'tenant'))
  EXECUTE FUNCTION public.runtime_configuration_epoch_source_v1('user');

CREATE TRIGGER runtime_configuration_epoch_user_update_v1
  AFTER UPDATE ON public.object_ref
  FOR EACH ROW WHEN (OLD.object_type IN ('user', 'tenant') OR NEW.object_type IN ('user', 'tenant'))
  EXECUTE FUNCTION public.runtime_configuration_epoch_source_v1('user');

CREATE TRIGGER runtime_configuration_epoch_user_delete_v1
  AFTER DELETE ON public.object_ref
  FOR EACH ROW WHEN (OLD.object_type IN ('user', 'tenant'))
  EXECUTE FUNCTION public.runtime_configuration_epoch_source_v1('user');
