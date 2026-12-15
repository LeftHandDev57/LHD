export const myOpenStemOrigin = 'https://hw.oerbookshelf.app';

const products = {
  rashio: {
    name: 'rāSHio',
    production: 'https://rashio.app',
    staging: 'http://localhost:8789',
  },
  officecraft: {
    name: 'OfficeCraft',
    production: 'https://officecraft.lefthanddev.com',
    staging: 'http://localhost:18706',
  },
  bookshelf: {
    name: 'bookSHelf',
    production: 'https://oerbookshelf.app',
    staging: 'http://localhost:18705',
  },
  myopenstem: {
    name: 'MyOpenSTEM',
    production: myOpenStemOrigin,
  },
};

export function destination(source, returnPath) {
  if (source === 'lefthandcloud') return { source, path: '/files/spaces/personal' };
  if (!Object.hasOwn(products, source)) return { source: '', path: '/' };
  if (source === 'rashio') return { source, path: '/signin.html' };
  if (source === 'officecraft') return { source, path: '/account' };
  if (source === 'myopenstem') {
    const path = ['/requestteacher.php', '/requeststudent.php'].includes(returnPath) ? returnPath : '/index.php';
    return { source, path };
  }
  return { source, path: localPath(returnPath) };
}

function localPath(path) {
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') ||
      path.length > 512 || /[\\\x00-\x20\x7f]/.test(path)) return '/';
  const parsed = new URL(path, 'https://oerbookshelf.app');
  if (parsed.origin !== 'https://oerbookshelf.app' ||
      /%(?:2f|5c|25|0[0-9a-f]|1[0-9a-f]|7f)/i.test(parsed.pathname)) return '/';
  let pathname;
  try {
    pathname = decodeURIComponent(parsed.pathname);
  } catch {
    return '/';
  }
  if (pathname.startsWith('//') || /^\/(?:api|auth)(?:\/|$)/i.test(pathname)) return '/';
  return parsed.pathname + parsed.search + parsed.hash;
}

export function continuation(env, signup) {
  const { source, path } = destination(signup.source, signup.return_path);
  if (source === 'lefthandcloud' && env.SIGNUP_LOOPBACK === '1') {
    return { name: 'LeftHandCloud', url: 'http://localhost:19200' + path };
  }
  if (!Object.hasOwn(products, source)) return { name: 'LeftHandDev', url: env.SITE_ORIGIN + '/' };
  const app = products[source];
  const origin = (env.SIGNUP_LOOPBACK === '1' ? app.staging : null) ?? app.production;
  return {
    name: app.name,
    url: origin + (source === 'bookshelf' ? '/auth/login?' + new URLSearchParams({ return: path }) :
      source === 'myopenstem' && path === '/requestteacher.php' ? '/lefthanddev.php?request=teacher' : path),
  };
}
