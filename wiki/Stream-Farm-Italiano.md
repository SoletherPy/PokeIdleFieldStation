# Farm dirette

![Vista completa di Farm Dirette](https://raw.githubusercontent.com/SoletherPy/PokeIdleFieldStation/main/docs/images/full-stream-farm.png)

Stream Farm segue i canali ufficiali PokeIdle su Twitch e Kick e utilizza i punti account per bonus XP, Cattura e Shiny.

## Preparazione

1. Collega Twitch o Kick da PokeIdle con l'account corretto.
2. Abilita la piattaforma in Stream Farm o Automazione.
3. Usa **Mostra diretta** se compare **Disconnesso**.
4. Completa l'accesso e torna alla pagina.

Le credenziali restano nella partizione Chromium dell'account.

## Modalità Lite

Lite è la modalità predefinita. Usa un worker leggero per account e piattaforma, invece di un browser completo per ogni stream. Controlla lo stato live, invia heartbeat e traccia i punti. Apre una pagina temporanea solo per forzieri bonus o riscatti.

## Modalità Browser

Browser mantiene un player completo nascosto per ogni stream. Usa più memoria, circa 180–380 MB per player. È utile per accesso manuale e fallback.

## Gestione di overlay e blocchi di sicurezza

- **Overlay sicuri nella pagina**: i banner dei cookie, gli avvisi per contenuti maturi o limite di età e i modali di benvenuto o introduzione vengono chiusi automaticamente senza interrompere il riscatto dei punti canale o la raccolta dei forzieri bonus.
- **Blocchi non risolvibili automaticamente**: le sfide di sicurezza (come CAPTCHA o Cloudflare Turnstile), la verifica in due passaggi e le schermate di accesso non vengono ignorate. Field Station le segnala nello stato e nel registro attività di **Farm Dirette**, invia una notifica desktop se attivata e applica un backoff progressivo tra i tentativi (da 5 minuti fino a 1 ora). Usa **Mostra diretta** per completare la verifica manualmente; una volta risolta, la segnalazione viene rimossa automaticamente.

## Opzioni

- priorità bonus XP, Cattura o Shiny;
- mantieni attivo o accumula ore;
- riserva di punti;
- limite di canali;
- limite concorrente Lite;
- riscatto manuale.

> Twitch e Kick possono rilevare o limitare queste automazioni. Usarle è a proprio rischio.
