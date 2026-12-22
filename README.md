# TempV2

Lecteur mobile de fichiers audio MP3 et de vidéos MP4, construit avec Expo et React Native.

## Fonctionnalités

- Import de plusieurs fichiers depuis l’appareil
- Détection des MP3 et MP4 du dossier Téléchargements sur Android
- Bibliothèque avec filtres audio et vidéo
- Tri par date d’ajout ou par titre
- Création, modification et suppression de playlists conservées sur l’appareil
- Pochettes intégrées des MP3, avec visuel de remplacement si aucune image n’est présente
- Lecture audio avec pause, reprise, avance/recul de 15 secondes et recherche
- Navigation vers le morceau précédent ou suivant
- Lecture successive des pistes d’une playlist, audio ou vidéo
- Boucle du morceau en cours ou boucle complète de la playlist
- Visualiseur audio en temps réel à partir du signal du morceau
- Recherche facultative de pochettes sur MusicBrainz, Cover Art Archive, Deezer, Apple Music, YouTube et YouTube Music avec validation du titre et de l’artiste; les titres japonais et les suffixes entre parenthèses sont également pris en charge
- Vérification à la demande des pochettes existantes; seules les correspondances fiables remplacent les images actuelles
- Pochettes trouvées téléchargées dans le stockage privé pour rester visibles hors ligne
- Lecture audio en arrière-plan et commandes précédent/suivant sur l’écran de verrouillage Android
- Lecture vidéo avec commandes natives
- Les fichiers audio ne sont jamais envoyés; seuls les titres et noms d’artistes peuvent être recherchés auprès de catalogues musicaux en ligne

## Démarrer

```sh
npm install
npx expo start
```

Ouvrez ensuite le projet sur un appareil ou un émulateur via Expo. Le scan de
Téléchargements et ses permissions nécessitent une compilation native Android ;
sur iOS, les fichiers restent accessibles via le bouton d’import.
Le visualiseur Android demande l’autorisation audio uniquement lorsqu’il est activé;
il analyse le signal lu et n’enregistre pas le microphone.
La recherche de pochettes en ligne ne démarre qu’après confirmation lors de l’import,
ou lorsque l’utilisateur appuie sur « Rechercher les pochettes manquantes ».
« Corriger les pochettes existantes » relance une recherche précise et conserve l’image
actuelle si les catalogues ne confirment pas le titre.
