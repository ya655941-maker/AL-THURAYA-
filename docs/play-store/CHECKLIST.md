# Google Play submission checklist — الثريا (com.thuraya.messenger)

Done in the repository:
- [x] Package `com.thuraya.messenger`, label الثريا, targetSdk 36, minSdk 24.
- [x] Signed release AAB + APK built by `.github/workflows/build-release.yml` (upload key stored only in GitHub Actions secrets).
- [x] Privacy policy `/privacy.html` and account-deletion page `/delete-account.html` served by the backend (set `SUPPORT_EMAIL`).
- [x] In-app account deletion (Settings → Account) deleting messages, files, statuses, sessions, push tokens.
- [x] Store texts: `listing-ar.md`, `listing-en.md`; Data safety: `data-safety.md`; Content rating: `content-rating.md`.
- [x] Icon 512×512: `public/pwa-512x512.png`; feature graphic: `docs/play-store/feature-graphic.png`.

Needs the owner's accounts:
- [ ] Google Play Console developer account (one-time USD 25 fee), identity verification.
- [ ] Production backend URL (set GitHub variable `VITE_API_ORIGIN`, rebuild).
- [ ] Firebase `google-services.json` for `com.thuraya.messenger` → secret `GOOGLE_SERVICES_JSON_BASE64`; service account → server secret `FIREBASE_SERVICE_ACCOUNT_JSON`.
- [ ] SMS provider (Twilio) for real OTP; Supabase for PostgreSQL + private storage.
- [ ] Phone screenshots from a real device on the production server.
- [ ] New personal developer accounts: closed test with ≥12 testers for 14 days before production access.
- [ ] Enrol in Play App Signing (default for new apps) and upload the AAB.
