// The one list of LeftHandDev apps. Everything that shows the apps reads it:
// the /apps launcher and lefthanddev.com/apps.json (written by `node signup/apps-sync.mjs`),
// the branded account page (imported directly by this Worker), and the shared app switcher.
//
// Plain text only: no HTML, no group names, no client ids. Each renderer escapes the text and
// may set the first "SH" of a name in the accent colour.
//
// signIn:  'lefthanddev'  LeftHandDev account only
//          'both'         LeftHandDev account, or the app's own password for now
//          'own'          the app's own sign-in for now
// status:  'live' | 'pilot' (invited accounts only) | 'soon' (not open yet)
// privacy: where the app's privacy notes live on lefthanddev.com
// group:   'workspace' (mail and files) | 'apps'; the switcher shows them as two sections
// mark:    up to 3 characters for the switcher tile; color: the tile colour (#rrggbb)
// short:   optional shorter label for a switcher tile
//
// When an app moves to LeftHandDev sign-in, change its signIn and run `node signup/apps-sync.mjs`.

import { APP_PAGES } from './app-pages.js';

export const APPS_VERSION = 1;

export const APPS = Object.freeze([
  {
    id: 'mail',
    name: 'LeftHandDev Mail',
    tagline: 'Webmail for @lefthanddev.com mailboxes.',
    url: 'https://mail.lefthanddev.com/',
    signInUrl: 'https://mail.lefthanddev.com/',
    signIn: 'lefthanddev',
    status: 'pilot',
    privacy: '/privacy#mail',
    group: 'workspace',
    mark: 'M',
    color: '#1d4f91',
    short: 'Mail',
  },
  {
    id: 'cloud',
    name: 'LeftHandCloud',
    tagline: 'Files and folders you can open in OfficeCraft.',
    url: 'https://drive.lefthanddev.com/',
    signInUrl: 'https://drive.lefthanddev.com/',
    signIn: 'lefthanddev',
    status: 'pilot',
    privacy: '/privacy#cloud',
    group: 'workspace',
    mark: 'C',
    color: '#00646e',
    short: 'Cloud',
  },
  {
    id: 'bookshelf',
    name: 'bookSHelf',
    tagline: 'Open textbooks with worked examples, notes and slides.',
    url: 'https://oerbookshelf.app/',
    signInUrl: 'https://oerbookshelf.app/auth/login',
    signIn: 'lefthanddev',
    status: 'live',
    privacy: '/privacy/bookshelf',
    group: 'apps',
    mark: 'bS',
    color: '#4e2a84',
  },
  {
    id: 'rashio',
    name: 'rāSHio',
    tagline: 'A statistics calculator for the intro course.',
    url: 'https://rashio.app/',
    signInUrl: 'https://rashio.app/signin',
    signIn: 'both',
    status: 'live',
    privacy: '/privacy/rashio',
    group: 'apps',
    mark: 'rS',
    color: '#9b1c4a',
  },
  {
    id: 'vershion',
    name: 'verSHion',
    tagline: 'Question banks in, printed tests and answer keys out.',
    url: 'https://vershion.lefthanddev.com/',
    signInUrl: 'https://vershion.lefthanddev.com/',
    signIn: 'both',
    status: 'live',
    privacy: '/privacy#vershion',
    group: 'apps',
    mark: 'vS',
    color: '#1f6f43',
  },
  {
    id: 'dad',
    name: 'D.A.D',
    tagline: 'Dynamic Assessment Developer, verSHion’s sibling for building assessments.',
    url: 'https://dad.lefthanddev.com/',
    signInUrl: 'https://dad.lefthanddev.com/',
    signIn: 'own',
    status: 'live',
    privacy: '/privacy#vershion',
    group: 'apps',
    mark: 'DAD',
    color: '#245a7a',
  },
  {
    id: 'officecraft',
    name: 'OfficeCraft',
    tagline: 'Documents, spreadsheets, slides and PDFs as tabs in one window.',
    url: 'https://officecraft.lefthanddev.com/',
    signInUrl: 'https://officecraft.lefthanddev.com/account',
    signIn: 'lefthanddev',
    status: 'live',
    privacy: '/privacy#officecraft',
    group: 'apps',
    mark: 'oc',
    color: '#8a3b12',
  },
  {
    id: 'inishial',
    name: 'iniSHial',
    tagline: 'A living syllabus that parents initial section by section.',
    url: 'https://inishial.lefthanddev.com/',
    signInUrl: 'https://inishial.lefthanddev.com/admin/login/',
    signIn: 'both',
    status: 'live',
    privacy: '/privacy/inishial',
    group: 'apps',
    mark: 'iS',
    color: '#6b3fa0',
  },
  {
    id: 'shcode',
    name: 'seSHion',
    tagline: 'A JavaScript classroom with lessons, an editor and autograding.',
    url: 'https://shcode.pages.dev/',
    signInUrl: 'https://shcode.pages.dev/',
    signIn: 'own',
    status: 'live',
    privacy: '/privacy/shcode',
    group: 'apps',
    mark: 'sS',
    color: '#7a4b00',
  },
  {
    id: '4u3d',
    name: '4U3D',
    tagline: 'A 3D-printing shop. Opening soon; bespoke pieces and repairs by request.',
    url: 'https://4u3d.lefthanddev.com/',
    signInUrl: 'https://4u3d.lefthanddev.com/',
    signIn: 'both',
    status: 'soon',
    privacy: '/privacy/4u3d',
    group: 'apps',
    mark: '4U',
    color: '#3a4a5c',
  },
]);

export const SIGN_IN_TEXT = Object.freeze({
  lefthanddev: 'Sign in with LeftHandDev',
  both: 'Sign in with LeftHandDev, or with its own password for now',
  own: 'Uses its own sign-in for now',
});

export const STATUS_TEXT = Object.freeze({
  live: 'Open',
  pilot: 'Invited accounts only',
  soon: 'Opening soon',
});

// The data as published at lefthanddev.com/apps.json.
// Each app also carries `for` (who it is for), the same text the home and app pages print, from app-pages.js.
export const appsDocument = () => ({ version: APPS_VERSION, apps: APPS.map(app => ({ ...app, for: APP_PAGES[app.id].for })) });
