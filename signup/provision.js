const capabilities = ['urn:ietf:params:jmap:core', 'urn:stalwart:jmap'];

export class AddressUnavailable extends Error {}

async function upstream(url, authorization, method, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    return await fetch(url, {
      method,
      redirect: 'manual',
      headers: { Authorization: authorization, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function jmap(env, method, params) {
  const response = await upstream(env.STALWART_URL, 'Bearer ' + env.STALWART_KEY, 'POST', {
    using: capabilities,
    methodCalls: [[method, params, 'request']],
  });
  if (!response.ok) throw new Error('Stalwart request failed: ' + response.status);
  const [returnedMethod, result] = (await response.json()).methodResponses[0];
  if (returnedMethod !== method) throw new Error('Stalwart rejected ' + method);
  return result;
}

async function lookupAlias(env, signup, domainId, description) {
  const { ids } = await jmap(env, 'x:MailingList/query', { filter: { text: signup.name } });
  if (!ids.length) return null;
  const { list } = await jmap(env, 'x:MailingList/get', {
    ids,
    properties: ['id', 'name', 'domainId', 'description', 'recipients'],
  });
  const alias = list.find(item => item.name === signup.name && item.domainId === domainId);
  if (!alias) return null;
  if (alias.description !== description ||
      Object.keys(alias.recipients).length !== 1 ||
      alias.recipients[signup.recovery_email] !== true) {
    throw new AddressUnavailable();
  }
  return alias.id;
}

export async function ensureAlias(env, signup) {
  const { list } = await jmap(env, 'x:Domain/get', { properties: ['id', 'name'] });
  const domain = list.find(item => item.name === 'lefthanddev.com');
  if (!domain) throw new Error('LeftHandDev mail domain is missing');
  const description = 'LeftHandDev account ' + signup.id;
  const result = await jmap(env, 'x:MailingList/set', {
    create: {
      signup: {
        name: signup.name,
        domainId: domain.id,
        description,
        recipients: { [signup.recovery_email]: true },
      },
    },
  });
  if (result.created?.signup?.id) return result.created.signup.id;
  const previous = await lookupAlias(env, signup, domain.id, description);
  if (previous) return previous;
  const error = result.notCreated?.signup;
  if (error?.type === 'alreadyExists' || error?.properties?.some(property =>
    ['name', 'emailAddress'].includes(property))) {
    throw new AddressUnavailable();
  }
  throw new Error('Stalwart did not create the forwarding address');
}

export function rauthy(env, path, method, body) {
  if (typeof env.RAUTHY_KEY !== 'string' || !env.RAUTHY_KEY) throw new Error('Rauthy service key missing');
  const key = env.RAUTHY_KEY.replace(/^API-Key\s+/, '');
  return upstream(env.RAUTHY_URL + path, 'API-Key ' + key, method, body);
}

export async function assertRauthyAddressAvailable(env, address) {
  const response = await rauthy(env, '/users/email/' + encodeURIComponent(address), 'GET');
  if (response.ok) throw new AddressUnavailable();
  if (response.status !== 404) throw new Error('Rauthy lookup failed: ' + response.status);
}

export async function createRauthyAccount(env, address) {
  const response = await rauthy(env, '/users', 'POST', { email: address, roles: [], language: 'en' });
  if (!response.ok) throw new Error('Rauthy account creation failed: ' + response.status);
  const user = await response.json();
  if (!user.id || user.email !== address) throw new Error('Unexpected Rauthy account response');
  return user.id;
}
