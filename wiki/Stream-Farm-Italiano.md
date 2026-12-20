# Farm dirette

![Stream Farm completa](https://raw.githubusercontent.com/SoletherPy/PokeIdleFieldStation/main/docs/images/full-stream-farm.png)

Stream Farm segue i canali ufficiali PokeIdle su Twitch e Kick e utilizza i punti account per bonus XP, Cattura e Shiny.

## Preparazione

1. Collega Twitch o Kick da PokeIdle con l'account corretto.
2. Abilita la piattaforma in Stream Farm o Automazione.
3. Usa **Show stream** se compare **Signed out**.
4. Completa l'accesso e torna alla pagina.

Le credenziali restano nella partition Chromium dell'account.

## Modalità Lite

Lite è la modalità predefinita. Usa un worker leggero per account e piattaforma, invece di un browser completo per ogni stream. Controlla lo stato live, invia heartbeat e traccia i punti. Apre una pagina temporanea solo per chest o redemption.

## Modalità Browser

Browser mantiene un player completo nascosto per ogni stream. Usa più memoria, circa 180–380 MB per player. È utile per accesso manuale e fallback.

## Opzioni

- priorità bonus XP, Capture o Shiny;
- keep active o stack hours;
- reserve punti;
- limite di canali;
- limite concorrente Lite;
- redemption manuale.

> Twitch e Kick possono rilevare o limitare queste automazioni. Usarle è a proprio rischio.
