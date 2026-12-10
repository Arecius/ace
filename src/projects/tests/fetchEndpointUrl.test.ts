import { assertEquals } from '@std/assert';
import { FetchEndpointUrl } from '@/projects/operations/fetchEndpointUrl.ts';

Deno.test('Projects.FetchEndpointUrl uses the published variable for the endpoint', async () => {
  const environment = {
    ACE_URL_ADMIN_UI: 'https://admin.shop-feature.localhost/',
    ACE_URL_WEB: 'http://127.0.0.1:38080/',
  };

  assertEquals(
    await FetchEndpointUrl.execute({ environment, endpoint: 'admin-ui' }),
    'https://admin.shop-feature.localhost/',
  );

  assertEquals(await FetchEndpointUrl.execute({ environment, endpoint: 'missing' }), undefined);
});
