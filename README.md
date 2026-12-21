# Atelier Audio

Éditeur audio dans l’esprit d’Audacity, pensé pour l’iPhone. C’est une application web installable (PWA) : elle s’ouvre dans Safari, s’ajoute à l’écran d’accueil et fonctionne ensuite hors ligne. Aucun fichier n’est envoyé sur internet.

## Ce que fait la version actuelle (étapes 1 à 3)

- Ouvrir un fichier audio depuis l’app Fichiers (MP3, M4A, AAC, WAV, AIFF, CAF, FLAC…), ou une vidéo (MOV, MP4) pour en récupérer le son. Les vidéos de l’iPhone avec audio spatial sont prises en charge : l’app extrait elle-même la piste stéréo AAC.
- Forme d’onde avec règle de temps et mini-carte de navigation.
- Gestes : glisser un doigt pour sélectionner, toucher pour placer le curseur, pincer pour zoomer, glisser les ronds pour ajuster la sélection.
- Couper, copier, coller, supprimer, rogner, remplacer par un silence, insérer un autre fichier.
- Annuler et rétablir (200 niveaux).
- Lecture, lecture de la sélection, lecture en boucle.
- Export en MP3 (128, 192 ou 320 kb/s) ou WAV, du fichier entier ou de la sélection, puis partage (AirDrop, Messages, Fichiers…).
- **Panneau Voix** : préréglages (homme, femme, enfant, âgée, géant, lutin, robot, monstre, alien, chuchotement, radio, téléphone, mégaphone), curseurs Hauteur, Corps, Grain, Souffle, Chaleur et Nasal, aperçu en boucle mis à jour en direct, comparaison avant/après, réglages personnels enregistrés.
- **Effets** : fondu d’entrée et de sortie, normaliser, volume, vitesse (avec ou sans changement de hauteur), égaliseur 5 bandes avec courbe et préréglages (voix plus claire, plus de basses…), inverser.
- **Silences** : raccourcir les blancs trop longs, ou découper le fichier en plusieurs morceaux exportés d’un coup ; seuil réglé automatiquement d’après le bruit de fond.
- **Réduire le bruit** (souffle, ronflement) : l’app mesure le bruit de fond puis l’atténue, avec un réglage de force.
- **Enregistrer au micro**, puis ouvrir l’enregistrement comme nouveau projet ou l’insérer au curseur.
- **Export M4A** (AAC) et **sonnerie iPhone `.m4r`** (40 s au plus, avec le mode d’emploi pour l’installer via GarageBand).
- **Projets sauvegardés automatiquement** sur l’iPhone (IndexedDB) : on les retrouve à la réouverture, avec renommage et suppression.
- **Prompt Suno** (bouton Suno ou Menu) : l’app analyse le morceau (tempo, tonalité, structure, voix et portrait de la voix — tessiture, grain, vibrato, phrasé —, caractère du son) et prépare tous les champs du mode Avancé de Suno — paroles avec les balises de sections, styles, styles à exclure, genre vocal, étrangeté, influence du style, titre — à copier. Tout est modifiable, et le catalogue de balises peut être complété dans l’app.
- Raccourcis clavier avec un clavier (espace, ⌘Z, ⌘X, ⌘C, ⌘V, ⌘A, ⌘T, Suppr).

## Feuille de route

1. ✅ Éditeur de base
2. ✅ Effets : fondus, normalisation, vitesse, égaliseur, **panneau Voix** (hauteur, corps, grain, souffle, préréglages)
3. ✅ Suppression des silences, découpage automatique, enregistrement au micro, sonneries `.m4r`, réduction de bruit, sauvegarde des projets
4. Prompt Suno : ✅ analyse et prompt ; à venir : retranscription des paroles
5. Séparation des pistes (voix, batterie, basse, guitare, piano, reste) par IA sur l’appareil
6. Multipiste, spectrogramme

## Installer sur iPhone

1. Ouvrir l’adresse de l’application dans **Safari**.
2. Toucher **Partager** puis **Sur l’écran d’accueil**.

L’application doit être servie en HTTPS (GitHub Pages, Netlify, Cloudflare Pages…) pour pouvoir être installée et fonctionner hors ligne.

Si le son ne sort pas alors que le bouton silencieux de l’iPhone est activé : sur iOS 17 et plus, l’application le contourne automatiquement ; sur les versions plus anciennes, il faut désactiver le mode silencieux.

## Développement

Aucune étape de compilation : ce sont des fichiers HTML, CSS et JavaScript (modules ES) servis tels quels.

```sh
npm start          # serveur local sur http://localhost:8080
npm test           # tests du modèle d’édition (Node 18+)
npm run e2e        # test de bout en bout dans Chromium, écran d’iPhone (Playwright requis)
```

### Organisation

| Fichier | Rôle |
|---|---|
| `js/track.js` | Modèle d’édition non destructif : la piste est une liste de segments qui pointent vers l’audio d’origine. Couper ou annuler ne copie aucun échantillon. |
| `js/waveform.js` | Dessin de la forme d’onde et gestes tactiles |
| `js/player.js` | Lecture par petits morceaux (économe en mémoire sur iPhone) |
| `js/mp4audio.js` | Extraction de la piste AAC des fichiers MP4/MOV (vidéos de l’iPhone) |
| `js/dsp/psola.js` | Moteur de voix principal (PSOLA) : repère chaque période de la voix et recolle des grains, pour changer hauteur et corps sans effet métallique ; grain rauque par irrégularités de période |
| `js/dsp/voice.js` | Chaîne de la voix ; vocodeur de phase (pour la musique et le tempo) qui sépare la hauteur (harmoniques) du timbre (enveloppe des formants, par cepstre) ; sert aussi au changement de tempo |
| `js/dsp/fft.js` | Transformée de Fourier rapide |
| `js/fx.js`, `js/fx-worker.js` | Catalogue des effets et préréglages ; calcul dans des workers, un par canal, en parallèle |
| `js/panels.js` | Panneaux Voix et Effets, aperçu en boucle |
| `js/encoders.js`, `js/mp3-worker.js` | Export WAV et MP3 (MP3 dans un worker) |
| `js/dsp/silence.js`, `js/dsp/denoise.js` | Détection des silences ; réduction de bruit par porte spectrale |
| `js/m4a.js` | Encodage AAC (WebCodecs, ou MediaRecorder en secours) et assemblage du fichier M4A / M4R |
| `js/storage.js` | Sauvegarde des projets dans IndexedDB |
| `js/recorder.js`, `js/rec-worklet.js` | Enregistrement au micro |
| `js/dsp/analyze.js` | Analyse musicale : tempo (attaques + autocorrélation), tonalité (chroma + profils de Krumhansl), sections (matrice d’auto-similarité et nouveauté), détection de voix |
| `js/suno.js`, `js/suno-tags.js`, `js/suno-page.js` | Genres probables, construction du prompt Suno, catalogue de balises, page Prompt Suno |
| `js/app.js` | Interface et branchements |
| `sw.js` | Cache hors ligne (changer `VERSION` à chaque publication) |

### Licences

L’encodeur MP3 [lamejs](https://github.com/zhuker/lamejs) est inclus sans modification dans `vendor/lamejs/`, sous licence LGPL (voir `vendor/lamejs/LICENSE`).
