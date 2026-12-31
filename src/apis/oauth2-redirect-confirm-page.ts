// Upstream: apis/internal/systemui (templates/layout.html,
// templates/oauth2RedirectConfirm.html)
//
// Upstream styles the page with the dashboard's CSS; here it carries its own,
// so that it works when access to /_/ is restricted.

const style = `
:root { color-scheme: light dark; }
body { margin: 0; padding: 2rem 1rem; font: 1rem/1.5 system-ui, sans-serif; text-align: center; }
main { max-width: 36rem; margin: 0 auto; }
h1 { font-size: 1.375rem; }
strong { overflow-wrap: anywhere; }
form { display: flex; flex-wrap: wrap; gap: 0.75rem; margin-top: 2rem; }
button { flex: 1 1 14rem; min-height: 3rem; padding: 0.5rem 1rem; border: 2px solid; border-radius: 0.375rem; font: inherit; font-weight: 600; cursor: pointer; }
button:focus-visible { outline: 3px solid Highlight; outline-offset: 2px; }
.cancel { border-color: #b3261e; background: Canvas; color: light-dark(#b3261e, #ff8f87); }
.confirm { border-color: #1f4fbf; background: #1f4fbf; color: #fff; }
`;

const styleHash = new Bun.CryptoHasher("sha256").update(style).digest("base64");

// form-action is left out on purpose: browsers may apply it to the redirect
// that answers the form too, and that one goes to the app's own origin.
export const oauth2ConfirmationCSP = `default-src 'none'; style-src 'sha256-${styleHash}'; base-uri 'none'; frame-ancestors 'none'`;

export interface OAuth2RedirectConfirmData {
  state: string;
  key: string;
  redirectIP: string;
  connectionIP: string;
}

export function renderOAuth2RedirectConfirm(data: OAuth2RedirectConfirmData): string {
  const state = Bun.escapeHTML(data.state);
  const key = Bun.escapeHTML(data.key);
  const redirectIP = Bun.escapeHTML(data.redirectIP);
  const connectionIP = Bun.escapeHTML(data.connectionIP);

  const reason =
    data.connectionIP === "" || data.connectionIP === data.redirectIP
      ? `<p>The host that initiated the authentication differs from the redirect.</p>
    <p><strong>If you don't trust the origin of the request, please cancel the authentication.</strong></p>`
      : `<p>We need an extra confirmation to ensure that it was you who initiated the request.</p>
    <p>The client IP (<strong>${connectionIP}</strong>) that started the authentication is different from the one that was just authorized (<strong>${redirectIP}</strong>).</p>
    <p><strong>If you don't recognize the above IP addresses, please cancel the authentication.</strong></p>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Confirm authentication</title>
  <style>${style}</style>
</head>
<body>
  <main>
    <h1>Confirm authentication</h1>
    ${reason}
    <form action="/api/oauth2-redirect/confirm" method="POST">
      <input type="hidden" name="state" value="${state}">
      <button type="submit" class="cancel">Cancel authentication</button>
      <button type="submit" name="key" value="${key}" class="confirm">Confirm authentication</button>
    </form>
  </main>
</body>
</html>
`;
}
