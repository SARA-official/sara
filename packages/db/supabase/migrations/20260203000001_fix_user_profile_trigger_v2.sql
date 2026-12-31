-- Fix handle_new_user() function v2 - include both id and user_id
-- This fixes the "Database error saving new user" error during registration

-- Drop the old trigger
DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;

-- Update the function to include both id and user_id, plus tenant_id
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER AS $$
DECLARE
  v_default_tenant_id UUID := '11111111-1111-1111-1111-111111111111';
BEGIN
  -- Check if there's a tenant_id in user metadata
  -- If not, use the default tenant
  INSERT INTO public.user_profiles (id, user_id, email, full_name, tenant_id)
  VALUES (
    NEW.id,
    NEW.id,
    NEW.email,
    COALESCE(NEW.raw_user_meta_data->>'full_name', split_part(NEW.email, '@', 1)),
    COALESCE(
      (NEW.raw_user_meta_data->>'tenant_id')::UUID,
      v_default_tenant_id
    )
  );

  -- Also create entry in user_preferences if it exists
  -- Check if table exists first
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'user_preferences' AND table_schema = 'public') THEN
    INSERT INTO public.user_preferences (user_id)
    VALUES (NEW.id)
    ON CONFLICT (user_id) DO NOTHING;
  END IF;

  RETURN NEW;
EXCEPTION
  WHEN UNIQUE_VIOLATION THEN
    -- Profile already exists, ignore
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- Recreate the trigger
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_new_user();

-- Add comment
COMMENT ON FUNCTION public.handle_new_user() IS 'Automatically creates user profile (with both id and user_id) and preferences when a new user signs up. Uses default tenant if none provided in metadata.';
