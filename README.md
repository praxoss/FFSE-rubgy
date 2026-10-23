<div align="center">
<img width="1200" height="475" alt="GHBanner" src="https://github.com/user-attachments/assets/0aa67016-6eaf-458a-adb2-6e31a0763ed6" />
</div>

# Run and deploy your AI Studio app

This contains everything you need to run your app locally.

View your app in AI Studio: https://ai.studio/apps/9adfb91a-51a5-4a14-88ef-9a36794dc855

## Run Locally

**Prerequisites:**  Node.js


1. Install dependencies:
   `npm install`
2. Set the `GEMINI_API_KEY` in [.env.local](.env.local) to your Gemini API key
3. Run the app:
   `npm run dev`

## Mise en ligne (ffse.implacables.fr)

Automatique : le serveur Hetzner recupere `main` chaque minute
(`ffse-pull.timer`, script `/usr/local/bin/ffse-pull`, utilisateur `deploy`,
dossier `/var/www/implacables`). A chaque nouveau commit il compile le front
dans `dist.new` (le site en ligne n'est pas touche si la compilation echoue),
bascule, redemarre PM2 (`implacables`) et verifie `/health` ; sinon il revient
tout seul a la version precedente. `npm install` n'est relance que si
`package.json` ou `package-lock.json` changent.

Journal : `ssh root@178.104.195.46 journalctl -u ffse-pull -n 30`.
