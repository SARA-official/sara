process.env.SARA_UNIT_TESTS = '1'
delete process.env.SARA_INTEGRATION_TESTS
// Unit tests run as the Dev runtime unless a test selects another identity before import.
process.env.SARA_RUNTIME_ENVIRONMENT ??= 'dev'
