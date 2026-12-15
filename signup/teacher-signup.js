import { myOpenStemOrigin } from './destination.js';

export const teacherSignin = myOpenStemOrigin + '/lefthanddev.php?request=teacher';

export function teacherSignupEnabled(env) {
  return env.LHD_ONE_EMAIL_SIGNUP === '1' && !env.LHD_ONE_EMAIL_CANARY_EMAILS &&
    /^[a-f0-9]{64}$/.test(env.MYOPENSTEM_TEACHER_SIGNUP_KEY ?? '');
}

export function teacherSignupFields(fields) {
  return {
    ...Object.fromEntries(['name', 'school', 'directory'].map(name => [name, (fields.get(name) ?? '').trim()])),
    work_email: (fields.get('work_email') ?? fields.get('email') ?? '').trim().toLowerCase(),
  };
}

export function validTeacherSignupFields({ name, school, directory }) {
  return name.length > 0 && name.length <= 101 && school.length > 0 && school.length <= 200 &&
    !/[<>\x00-\x1f]/.test(name + school) &&
    (directory === '' || (directory.startsWith('https://') && directory.length <= 500 &&
      !/[\\\x00-\x20\x7f]/.test(directory) && URL.canParse(directory)));
}

export function isTeacherSignup(signup) {
  return Boolean(signup?.teacher_request || signup?.teacher_submitted_at);
}

export async function completeTeacherSignup(env, signup) {
  if (!teacherSignupEnabled(env)) throw new Error('Teacher signup is unavailable');
  const secret = env.MYOPENSTEM_TEACHER_SIGNUP_KEY;
  if (!signup.teacher_submitted_at) {
    const { name, school, directory, work_email } = JSON.parse(signup.teacher_request);
    const result = await fetch(myOpenStemOrigin + '/teacher-signup-callback.php', {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(12000),
      headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, school, directory, subject: signup.rauthy_id, email: work_email ?? signup.recovery_email }),
    });
    if (result.status !== 204) {
      console.warn('MyOpenSTEM teacher signup callback rejected', result.status, result.headers.get('cf-mitigated') === 'challenge');
      throw new Error('Teacher request could not be saved');
    }
    await env.SIGNUPS.prepare('UPDATE signups SET teacher_submitted_at = ?, teacher_request = NULL WHERE id = ? AND teacher_submitted_at IS NULL')
      .bind(Date.now(), signup.id).run();
  }
  const receipt = (Math.floor(Date.now() / 1000) + 600) + '.' + crypto.randomUUID().replaceAll('-', '');
  const encode = value => new TextEncoder().encode(value);
  const key = await crypto.subtle.importKey('raw', encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, encode('teacher-signup-confirmed:' + receipt));
  const hex = Array.from(new Uint8Array(signature), byte => byte.toString(16).padStart(2, '0')).join('');
  return myOpenStemOrigin + '/teacher-signup-complete.php?receipt=' + receipt + '.' + hex;
}
