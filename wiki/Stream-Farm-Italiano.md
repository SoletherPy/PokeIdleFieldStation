# Farm dirette

![Vista completa di Farm Dirette](https://raw.githubusercontent.com/SoletherPy/PokeIdleFieldStation/main/docs/images/full-stream-farm-it.png)

Stream Farm segue i canali ufficiali PokeIdle su Twitch e Kick e utilizza i punti account per bonus XP, Cattura e Shiny.

## Preparazione

1. Collega Twitch o Kick da PokeIdle con l'account corretto.
2. Abilita la piattaforma in Stream Farm o Automazione.
3. Usa **Accedi** se compare **Disconnesso**.
4. Completa l'accesso e torna alla pagina.

Le credenziali restano nella partizione Chromium dell'account.

## Modalità Lite

Lite usa un processo leggero per account e piattaforma. Le preferenze Browser passano a Lite senza modificare gli accessi, i limiti, la riserva o la priorità dei bonus. Le pagine temporanee per forzieri e riscatti si aprono una alla volta per account.

## Stato e ripristino

Apri **Canali e ricompense** per i punti all’ora, il saldo e i limiti. Il limite Lite iniziale è di due canali per piattaforma e account. Il limite totale iniziale è 12. Per una verifica scegli **Accedi** e torna a Farm dirette. Dopo arresti ripetuti o 25 minuti senza punti sui canali in diretta, scegli **Riprova**. I riscatti in sospeso e i tempi di attesa vengono mantenuti.

## Gestione di overlay e blocchi di sicurezza

- **Overlay sicuri nella pagina**: i banner dei cookie, gli avvisi per contenuti maturi o limite di età e i modali di benvenuto o introduzione vengono chiusi automaticamente senza interrompere il riscatto dei punti canale o la raccolta dei forzieri bonus.
- **Blocchi non risolvibili automaticamente**: le sfide di sicurezza (come CAPTCHA o Cloudflare Turnstile), la verifica in due passaggi e le schermate di accesso non vengono ignorate. Field Station le segnala nello stato e nel registro attività di **Farm Dirette**, invia una notifica desktop se attivata e applica un backoff progressivo tra i tentativi (da 5 minuti fino a 1 ora). Usa **Accedi** per completare la verifica manualmente; una volta risolta, la segnalazione viene rimossa automaticamente.

## Opzioni

- priorità bonus XP, Cattura o Shiny;
- mantieni attivo o accumula ore;
- riserva di punti;
- limite di canali;
- limite concorrente Lite;
- riscatto manuale.

> Twitch e Kick possono rilevare o limitare queste automazioni. Usarle è a proprio rischio.
