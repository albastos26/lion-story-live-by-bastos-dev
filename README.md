<div align="center">

<img src="docs/screenshots/accueil.jpg" alt="Page d’accueil entre deux concerts : le lion, sa crinière de barres de son et l’affiche du concert passé" width="100%">

# Lion Story Live

**La salle de concert en ligne de Lion Story.**<br>
Un billet, une personne, un appareil. Le groupe joue à Kigali, le public regarde de partout.

[**Voir le site**](https://lion-story-live-gold.vercel.app) &nbsp;·&nbsp; [Fonctionnement](#comment-ça-marche) &nbsp;·&nbsp; [Architecture](#architecture) &nbsp;·&nbsp; [Installation](#installation) &nbsp;·&nbsp; [Sécurité](#sécurité)

![TypeScript](https://img.shields.io/badge/TypeScript-231006?style=flat-square&logo=typescript&logoColor=f3b83f)
![React 19](https://img.shields.io/badge/React_19-231006?style=flat-square&logo=react&logoColor=f3b83f)
![Node.js](https://img.shields.io/badge/Node.js-231006?style=flat-square&logo=nodedotjs&logoColor=f3b83f)
![Postgres](https://img.shields.io/badge/Postgres-231006?style=flat-square&logo=postgresql&logoColor=f3b83f)
![WebRTC](https://img.shields.io/badge/WebRTC-231006?style=flat-square&logo=webrtc&logoColor=f3b83f)
![Vercel](https://img.shields.io/badge/Vercel-231006?style=flat-square&logo=vercel&logoColor=f3b83f)

</div>

---

Un direct ordinaire montre la vidéo à tout le monde. Ici, le serveur vérifie un droit d’accès **avant** de donner l’image, puis continue de le vérifier pendant tout le concert. Si l’organisateur bloque quelqu’un, sa page se ferme et sa vidéo est coupée à la source.

## Comment ça marche

```mermaid
sequenceDiagram
    actor S as Spectateur
    participant L as Lion Story Live
    actor O as Organisateur
    S->>S: Achète son billet sur Sinc
    S->>L: Nom, téléphone, référence du billet
    L-->>O: Nouvelle demande, tout de suite
    O->>L: Compare avec Sinc et valide
    L-->>S: Lien personnel
    S->>L: « Entrer dans le live »
    Note over S,L: L’accès se fixe à ce navigateur, une seule fois
    O->>L: « Passer en direct »
    L-->>S: L’image arrive toute seule
```

## Côté public

<table>
<tr>
<td width="25%"><img src="docs/screenshots/accueil-telephone.jpg" alt="Accueil sur téléphone"></td>
<td width="25%"><img src="docs/screenshots/demande-telephone.jpg" alt="Demande d’accès"></td>
<td width="25%"><img src="docs/screenshots/acces-pret-telephone.jpg" alt="Accès prêt"></td>
<td width="25%"><img src="docs/screenshots/salle-telephone.jpg" alt="La salle en direct"></td>
</tr>
<tr>
<td align="center">Accueil</td><td align="center">Demande</td><td align="center">Accès prêt</td><td align="center">La salle</td>
</tr>
</table>

![La salle pendant un direct, sur ordinateur](docs/screenshots/salle.jpg)

- **Un accueil qui vit entre deux concerts** : on fait glisser l’affiche du dernier concert, et le lion apparaît derrière. Ses yeux suivent le doigt et sa crinière bat comme un égaliseur.
- **Pensé d’abord pour le téléphone**, sans application ni mot de passe.
- **Français ou anglais** selon le navigateur, avec l’heure de Kigali et l’heure du spectateur.
- **Chat, cœurs, bravos et feux** qui montent sur la vidéo.
- **Reconnexion automatique** si l’image, le chat ou internet se coupe.

## Côté organisateur

![Le Studio pendant un direct](docs/screenshots/studio-direct.jpg)

| Direct | Accès | Statistiques |
| --- | --- | --- |
| Aperçu, niveau du son, coupure du micro | Valider, refuser, repérer un billet présenté deux fois | Spectateurs dans le temps |
| **Régie jusqu’à 4 caméras**, coupe d’un clic ou aux touches 1 à 4 | Lien par WhatsApp, nouveau lien, blocage | Temps moyen regardé |
| Retour automatique si une caméra n’envoie rien | Liste de 500 personnes d’un coup | Réactions et messages |
| Repousser de 15 minutes, revenir au compte à rebours | Export CSV | |

![La liste des accès : valider, envoyer le lien, bloquer](docs/screenshots/studio-acces.jpg)

Le Studio n’est **jamais visible** du public : aucun lien n’y mène, et son adresse affiche « Cette page n’existe pas » à toute autre personne.

<details>
<summary><b>Brancher une vraie caméra (Canon VIXIA HF G50)</b></summary>

<br>

```mermaid
flowchart LR
    C1[Caméra 1] -- mini-HDMI --> K1[Carte de capture USB]
    C2[Caméra 2] -- HDMI --> K2[Carte de capture USB]
    M[Table de mixage] -- audio --> PC
    K1 --> PC[PC, Studio dans le navigateur]
    K2 --> PC
    PC --> L((En direct))
```

1. Caméra sur le **secteur** : sur batterie, elle s’éteint après 5 minutes sans action.
2. Sortie **HDMI OUT** (mini-HDMI) vers une **carte de capture USB**, puis le PC. Une carte par caméra.
3. Menu de la caméra, *Display Setup* : **Output Onscreen Displays** sur *Off*, pour cacher les textes.
4. Dans le Studio : **Allumer la caméra**, choisir la carte de capture, puis **Régie multi-caméras**.
5. Pour le son, préférer la sortie de la table de mixage.

</details>

## Architecture

```mermaid
flowchart LR
    subgraph Navigateurs
        ST[Studio<br/>caméras et régie]
        SP[Salle<br/>vidéo, chat, réactions]
    end
    subgraph Vercel
        P[Pages React]
        F[Serveur Node<br/>accès, chat, statistiques]
    end
    DB[(Postgres<br/>Neon)]
    V{{Service vidéo<br/>WebRTC}}
    ST -- image et son --> V
    V -- image et son --> SP
    ST & SP <-- temps réel --> F
    P -.-> ST & SP
    F <--> DB
    F -- autorise ou coupe --> V
```

La vidéo ne passe pas par le serveur du site. Il garde la clé du service vidéo et ouvre une connexion pour chaque spectateur, après contrôle.

| Dossier | Contenu |
| --- | --- |
| `server/` | Accès, billets, salles, vidéo, sécurité |
| `web/` | Pages du public et Studio |
| `shared/` | Langues : une de plus = un fichier |
| `scripts/` | Démarrage local, construction pour Vercel |
| `test/` | Tests du serveur et tests dans de vrais navigateurs |

**Deux façons de tourner, un seul code**

| | En ligne | Sur un PC |
| --- | --- | --- |
| Base | Postgres | SQLite, rien à installer |
| Vidéo | Cloudflare Realtime | [MediaMTX](https://github.com/bluenviron/mediamtx) intégré, avec OBS en RTMP ou WHIP |
| Usage | Le public | Répétitions, réseau de la salle |

## Sécurité

- **Lien personnel** : code aléatoire de 128 bits et signature HMAC-SHA256, comparée à temps constant.
- **Un appareil** : jeton secret en cookie `HttpOnly`, seule son empreinte est gardée. Si deux appareils entrent en même temps, un seul réussit.
- **Ouvrir le lien ne suffit pas** : il faut cliquer, donc un aperçu WhatsApp ne consomme rien.
- **Blocage réel** : la connexion vidéo est coupée côté service, pas seulement cachée à l’écran.
- **Marquage** : téléphone masqué et numéro de commande se déplacent sur l’image.
- **Mots de passe** hachés avec scrypt, limites d’essais partagées entre les serveurs, en-têtes stricts (CSP, `X-Frame-Options`).
- **Aucun secret dans ce dépôt** : ils sont dans les réglages de Vercel, ou dans `data/` sur un PC.

## Installation

Il faut [Node.js](https://nodejs.org) 22.18 ou plus récent.

```bash
npm install
```

```bash
npm start
```

Le site s’ouvre sur `http://localhost:8080`. L’adresse du Studio et le mot de passe sont écrits dans `data/connexion-organisateur.txt`. Sur Windows, un double-clic sur **Lancer Lion Story.cmd** fait tout.

<details>
<summary><b>Réglages</b></summary>

<br>

Sur un PC, copier `.env.example` sous le nom `.env`. En ligne, les mettre dans les variables d’environnement de Vercel.

| Nom | Rôle |
| --- | --- |
| `DATABASE_URL` | Adresse Postgres. Vide : SQLite local |
| `LIVE_SECRET` | Signe les liens. Le changer annule tous les liens envoyés |
| `ADMIN_PATH` | Adresse secrète du Studio |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | Premier compte organisateur, créé dans une base vide |
| `PUBLIC_URL` | Adresse du site dans les liens WhatsApp |
| `TICKETS` | `sinc` (validation à la main) ou `paypack` (MTN MoMo, Airtel Money) |
| `SINC_URL`, `SINC_CODE` | Événement et code de paiement, à changer à chaque concert |
| `VIDEO` | `realtime`, `local`, `cloudflare`, `upstream` ou `hls` |
| `REALTIME_APP_ID`, `REALTIME_APP_SECRET` | Service vidéo en ligne |

</details>

<details>
<summary><b>Mettre en ligne</b></summary>

<br>

```bash
npm run build:vercel
```

```bash
npx vercel deploy --prebuilt --prod
```

</details>

## Tests

```bash
npm test
```

```bash
npm run build
```

```bash
npm run test:e2e
```

Les tests du serveur passent aussi sur un vrai Postgres embarqué, avec `TEST_PG=1`. Les tests de bout en bout ouvrent de vrais navigateurs : une caméra simulée envoie, d’autres reçoivent, et le test vérifie que **l’image bouge** et que **le son arrive**. Ils coupent aussi la caméra, le moteur vidéo et la page de l’organisateur, puis attendent le retour de l’image.

## État du projet

- [x] Site, accès, chat et Studio en ligne
- [x] Base Postgres en ligne
- [x] Régie multi-caméras
- [ ] Relier le service vidéo en ligne
- [ ] Essai avec les vraies caméras, sur iPhone, sur Android et en données mobiles
- [ ] Essai de charge avec le public attendu
- [ ] Texte sur la vie privée et conditions de vente

---

<div align="center">

Réalisé par [albastos26](https://github.com/albastos26) à Kigali, pour Lion Story.<br>
<sub>L’affiche, le nom et l’image du groupe appartiennent à Lion Story. Tous droits réservés. Les captures montrent des noms d’exemple et une image de test.</sub>

</div>
