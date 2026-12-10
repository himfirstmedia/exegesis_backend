# Google direct redirect: backend checklist

The web app uses Firebase REST for the same-tab Google account chooser on both
localhost and production. Google returns to a dedicated processing page:

- Production: `https://app.exegesisproject.org/auth/google/callback`
- Local: `http://localhost:8080/auth/google/callback`

The callback validates the tab-bound state and exchanges the code with Firebase
`accounts:signInWithIdp`, using the session ID from `accounts:createAuthUri`.
The web app then sends Google's **`oauthIdToken`**, not Firebase's `idToken`,
to `POST /auth/google-login`. Only after backend verification succeeds does it
establish the app session and navigate into the app. `/login` is not the final
destination or the new callback URL.

## Exact configuration

| Field | Production value |
| --- | --- |
| Firebase authorized domain (hostname only) | `app.exegesisproject.org` |
| Google Web client JavaScript origin (no path) | `https://app.exegesisproject.org` |
| Google Web client redirect URI (full URL with path) | `https://app.exegesisproject.org/auth/google/callback` |
| Backend `CLIENT_URL` | `https://app.exegesisproject.org` |
| Backend `GOOGLE_WEB_CLIENT_ID` | `683836491679-eqdr1gr26k496p42u6rcs0sc0gqcu8jq.apps.googleusercontent.com` |

In the same Google Web client, also authorize origin `http://localhost:8080`
and callback `http://localhost:8080/auth/google/callback` for development.
Firebase already authorizes `localhost` and the production app hostname.
Google sign-in was verified enabled on December 10, 2026.

## Console links

1. [Firebase Authentication settings](https://console.firebase.google.com/project/exegesis-bd116/authentication/settings)
   → Authorized domains. Enter hostnames, not full URLs.
2. [Google Cloud credentials](https://console.cloud.google.com/apis/credentials?project=exegesis-bd116)
   → matching **Web application** client → origins and redirect URIs.
3. Save and reopen to verify; keep existing Firebase/mobile/older build entries.

The JSON listing `projectId` and `authorizedDomains` is normal configuration,
not a login error.

## Backend checks

- Local `.env`/`.env.example` include the Web client ID above; deployed variables
  must be checked separately.
- `src/modules/auth/service.js` merges `GOOGLE_WEB_CLIENT_ID`,
  `GOOGLE_CLIENT_ID`, and `GOOGLE_OAUTH_CLIENT_IDS`. Preserve mobile audiences.
- `src/config/corsOrigins.js` already permits the production app origin.
- No OAuth client secret or Firebase Admin key belongs in the browser.
- Restart/redeploy backend if its environment changes.
- Never disable token verification to work around a redirect failure.

The direct REST Login flow replaces the earlier SDK iframe workaround: it does
not require a `/__/auth/*` reverse proxy or `VITE_FIREBASE_AUTH_DOMAIN`. Deploy
the new **web build** with the callback route before testing production.

## Acceptance

Verify the chooser uses the dedicated callback URL; after choosing an account,
the callback should show a processing screen, then backend `google-login` must
succeed with `returnCode: 200` before signed-in navigation. A new account may need
registration/onboarding instead. If no backend request is sent, inspect the
Firebase code exchange first. Test with third-party cookies blocked.

Full hosting/deployment/troubleshooting instructions are in
`web/docs/google-redirect-login.md` in the combined workspace.
