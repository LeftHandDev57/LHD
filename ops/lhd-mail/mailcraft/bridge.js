{
  const { binding, ...account } = hostedMailbox;

  window.mailcraftJmap = {
    accounts: [account],
    async secret(email, session) {
      if (email !== account.email || session !== account.session) {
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
