{
  const { binding, groups = [], ...account } = hostedMailbox;
  // The person's own mailbox, then any group mailboxes they belong to (all with the same LeftHandDev token).
  const accounts = [account, ...groups];

  window.mailcraftJmap = {
    accounts,
    async secret(email, session) {
      if (!accounts.some(a => a.email === email && a.session === session)) {
        throw new Error('Mailbox credential does not match.');
      }
      const response = await fetch('/auth/token', {
        method: 'POST',
        headers: { 'X-MailCraft-Session': binding },
      });
      if (response.status === 401) location.replace('/');
      if (!response.ok) throw new Error('Sign in again to open the mailbox.');
      return (await response.json()).accessToken;
    },
  };

  const tabs = typeof BroadcastChannel === 'function' ? new BroadcastChannel('lhd-mail') : null;
  tabs?.addEventListener('message', () => location.replace('/'));
  document.querySelector('#lhd-sign-out').addEventListener('submit', async (event) => {
    event.preventDefault();
    const response = await fetch('/auth/sign-out', {
      method: 'POST',
      headers: { 'X-MailCraft-Session': binding },
    });
    if (response.ok || response.status === 401) {
      tabs?.postMessage('signed-out');
      location.replace('/');
    }
  });
  document.addEventListener('lhd-switcher:signout', (event) => {
    event.preventDefault();
    document.querySelector('#lhd-sign-out').requestSubmit();
  });
  addEventListener('pageshow', (event) => {
    if (event.persisted) location.reload();
  });
}
