# Mockingjay

*May the odds…*

The league's NFL betting challenge as a Home Screen app for iPhone and Android.

- The app files here (HTML, CSS, JavaScript, icons) are public by design. They hold no secrets.
- All data and every rule (who you are, wager caps, kickoff locks, bankroll limits, grading) live in the league's Google Apps Script, which checks each player's private link on every request.
- `config.js` holds the Apps Script web app URL and the public Firebase settings.
- Chat and notifications use Firebase (project `mockingjay-ce27e`): messages live in Firestore, protected by `firestore.rules` (paste these into Firebase console → Firestore → Rules). The league's Apps Script signs each player in to Firebase and sends every notification; the Firebase service account key lives only in Apps Script Script Properties.
- `sw.js` is the service worker that shows notifications. It doesn't cache anything, so updates load straight away.
- Times show in each phone's own time zone. League rules (kickoff locks, weeks, grading) stay on Mountain time on the server.

Hosted with GitHub Pages: Settings → Pages → Deploy from a branch → `main` / root.
