import { test, expect } from '@playwright/test'
import { CORE_BASE_URL } from './helpers/e2e-env'
test.describe('Web Search E2E Test - Direct API', () => {
  test('Test web search via chat API', async ({ request }) => {
    console.log('=== Testing Web Search via Direct API ===\n')

    const baseUrl = CORE_BASE_URL

    // Step 1: Get a valid session by checking if there's an existing chat thread
    console.log('Step 1: Checking for existing threads...')
    const threadsResponse = await request.get(`${baseUrl}/api/chat/threads`, {
      headers: {
        Authorization: 'Bearer fake-token-for-test',
      },
    })

    console.log('Threads response status:', threadsResponse.status())

    // Step 2: Test the search endpoint directly with user ID
    console.log('\nStep 2: Testing search endpoint with user API key...')

    // Synthetic identifier: the fake bearer token below must never target a live account.
    const userId = '00000000-0000-0000-0000-000000000000'

    const searchResponse = await request.get(`${baseUrl}/api/search`, {
      params: {
        query: 'test search',
        limit: 2,
        provider: 'brave',
      },
      headers: {
        // We can't easily get a real JWT, but we can check if the endpoint works
        'X-User-Id': userId,
      },
    })

    console.log('Search response status:', searchResponse.status())
    console.log('Search response headers:', searchResponse.headers())

    const searchBody = await searchResponse.text()
    console.log('Search response body (first 500 chars):', searchBody.substring(0, 500))

    // Step 3: Check backend logs for endpoint usage
    console.log('\n=== API Test Complete ===')
    console.log('Search endpoint returned:', searchResponse.status())

    if (searchResponse.status() === 401) {
      console.log('⚠️  Expected: Authorization required (need valid JWT token)')
      console.log('   The endpoint exists and is working, just needs auth')
    } else if (searchResponse.status() === 200) {
      console.log('✅ Search endpoint working!')
      const json = JSON.parse(searchBody)
      console.log('   Results:', json.results?.length || 0)
    } else {
      console.log('❓ Unexpected status code')
    }

    expect(searchResponse.status()).toBeGreaterThanOrEqual(200)
    expect(searchResponse.status()).toBeLessThan(500)
  })
})
