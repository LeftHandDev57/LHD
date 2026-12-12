async function relay(env, path, method, body) {
  if (!env.ACTIVATION_RELAY_URL || !env.ACTIVATION_RELAY_KEY) throw new Error('Activation relay is not configured');
  return fetch(env.ACTIVATION_RELAY_URL + path, {
    method, redirect: 'manual', signal: AbortSignal.timeout(4000),
    headers: { Authorization: 'Bearer ' + env.ACTIVATION_RELAY_KEY, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

export async function reserveActivation(env, signup, address, kind = 'signup') {
  const result = await relay(env, '/activation/' + signup.id, 'PUT', kind === 'signup' ? { address } : { address, kind });
  if (result.status !== 204) throw new Error('Activation reservation failed');
}

// Frees an address held by a finished or abandoned reservation (a sign-up receipt lives 24 hours, and the relay keeps one
// row per address). Best effort: a failure only means the next reservation may be refused and the teacher asks again.
export async function releaseActivation(env, id) {
  try {
    await relay(env, '/activation/' + id, 'DELETE');
  } catch {
    // ignored on purpose
  }
}

export async function activationToken(env, signup) {
  const response = await relay(env, '/activation/' + signup.id + '/' + signup.rauthy_id, 'GET');
  if (response.status === 404) return null;
  if (!response.ok) throw new Error('Activation lookup failed');
  const { token } = await response.json();
  if (typeof token !== 'string' || !/^[A-Za-z0-9]{64}$/.test(token)) throw new Error('Invalid activation receipt');
  return token;
}
