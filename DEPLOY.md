# 🎲 Casino Entre Potes — Deploy Guide

## Déploiement sur Render (gratuit, 5 min)

### Étape 1 : Mettre le projet sur GitHub
1. Va sur [github.com](https://github.com) → New repository → nomme-le `casino-entre-potes`
2. Dans un terminal :
```bash
cd casino-entre-potes
git init
git add .
git commit -m "🎲 Casino Entre Potes"
git remote add origin https://github.com/TON_PSEUDO/casino-entre-potes.git
git push -u origin main
```

### Étape 2 : Déployer sur Render
1. Va sur [render.com](https://render.com) → Sign up (gratuit)
2. Clique **"New +"** → **"Web Service"**
3. Connecte ton repo GitHub et sélectionne `casino-entre-potes`
4. Render détecte automatiquement les settings grâce à `render.yaml`
5. Clique **"Create Web Service"**
6. Attends ~2 minutes → ton app est en ligne sur `https://casino-entre-potes.onrender.com`

### Étape 3 : Envoie le lien à tes potes 🎉
Partage l'URL. Chacun crée une room ou rejoint avec le code à 4 lettres.

---

## Jouer en local (sans déploiement)
```bash
npm install
npm start
# → http://localhost:3000
```
Tes potes sur le même réseau peuvent se connecter via ton IP local.

---

## Les Culots 🎲
- Chaque joueur commence avec **500 Culots**
- Gagne des Culots au casino (Roulette, Blackjack, Slots)
- Dépense-les dans les **Cartes Joker** pour foutre le chaos en jeu réel

## Cartes Joker 🃏
- 🎮 **Gaming** : Véto Royal, Mon Jeu Mes Règles, Équipe Forcée, Surrender Imposé...
- 💬 **Discord** : Mute Forcé, Caste Ton Écran, Pseudo Humiliant...
- 😈 **Piège** : Imposteur, Bombe à Retardement, Joker Sauvage...
- 🛡️ **Défense** : Bouclier, Reflet, Pacte de Non-Agression
- ⭐ **Custom** : Crée tes propres cartes via "+ Créer une carte"
