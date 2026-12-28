# Parkering · Brf Strandudden

Webbapp för föreningens parkeringar på **https://parkering.strandudden.app**.
Körs helt på Cloudflare: en Worker (API, `src/index.ts`) och en D1-databas (SQLite) som också serverar de statiska filerna i `public/`.

## Funktioner

**Medlem**
- Se sin parkeringsplats, eller sin plats i kön.
- Låna ut sin plats under en period (från–till och med), med ett valfritt meddelande.
- Se vem som bokat platsen (namn, telefon, regnr) och avboka vid behov.
- Boka grannars utlånade platser. Telefonnummer och registreringsnummer krävs.
- Ändra namn, telefon och lösenord.

**Admin** (fliken Admin)
- **Platser:** lägg upp platser (t.ex. `1-40, G1-G5, 45`), ändra nummer/beskrivning och koppla en innehavare.
- **Medlemmar:** lägg till medlemmar, få en inbjudningslänk (gäller 14 dagar), skapa länk för nytt lösenord, ändra roll och ta bort.
- **Kö:** ställ medlemmar i kö, ändra ordning, ta bort och tilldela en ledig plats (medlemmen lämnar då kön automatiskt).

**Tillgänglighet** (samma modell som Storudden Online)
- Varje användare väljer under Profil → *Visning och tillgänglighet*:
  - **Textstorlek:** Normal, Stor eller Extra stor (100, 125 eller 150 %)
  - **Färgtema:** Som telefonen, Ljust, Mörkt eller Hög kontrast
  - **Visning:** Luftig eller Kompakt
- Valen sparas på kontot och följer med mellan enheter. Telefonens egen textstorlek och zoom gäller också.
- All text klarar WCAG AAA-kontrast (7:1) i alla teman. Kontrolleras med `npm run test:contrast`.
- Det finns tydliga fokusmarkeringar och klickytor på minst 44 px. Rörelser stängs av när telefonen ber om mindre rörelse. Det finns en skip-länk, och skärmläsare får rätt rubriker och etiketter.
- Layouten klarar extra stor text utan att sidan behöver scrollas i sidled.

**Profil:** medlemmen ser sin lägenhet, e-post och parkering men kan bara ändra namn och telefon. Resten ändras av admin, och servern ignorerar försök att ändra något annat.

Inloggning sker med e-post och lösenord. Inga mejl skickas från appen. Admin skickar inbjudningslänken själv, via SMS eller mejl (knappen "Dela" på mobilen).

## Driftsättning (första gången)

```sh
npm install
npx wrangler login

# 1. Skapa databasen och klistra in database_id i wrangler.jsonc
npx wrangler d1 create brf-parking

# 2. Skapa tabellerna
npm run db:migrate:remote

# 3. Sätt en hemlig installationskod (används en gång för att skapa första admin)
npx wrangler secret put SETUP_TOKEN

# 4. Publicera. Domänen parkering.strandudden.app kopplas automatiskt
#    eftersom zonen strandudden.app ligger i samma Cloudflare-konto.
npm run deploy
```

Öppna sedan https://parkering.strandudden.app och skapa första administratören med installationskoden.
Efter det går det inte att köra installationen igen.

## Uppdatera

**Automatiskt:** varje push till `master` rullas ut av GitHub Actions (`.github/workflows/deploy.yml`):
typkontroll, kontrasttest, D1-migreringar, `wrangler deploy` och en kontroll att sajten svarar.
Två utrullningar körs aldrig samtidigt. Workflowen kan också startas för hand under Actions → Deploy.

GitHub-secrets: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`.
Worker-secrets (sätts en gång med `npx wrangler secret put <NAMN>`): `SETUP_TOKEN`, `RESEND_API_KEY`.

**För hand** (kräver Cloudflare-nycklarna i `.env` eller `npx wrangler login`):

```sh
npm run db:migrate:remote      # om nya filer lagts i migrations/
npm run deploy
```

## Lokal utveckling

```sh
npm install
npm run db:migrate:local
npm run dev                    # http://localhost:8787, installationskod: lokal-test (.dev.vars)
```

## Backup

```sh
npx wrangler d1 export brf-parking --remote --output backup.sql
```
D1 har dessutom inbyggd Time Travel (återställning upp till 30 dagar bakåt).
