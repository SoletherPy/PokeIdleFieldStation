# Risoluzione dei problemi

## Prima lettura dei log

Apri **Impostazioni → Apri cartella dati** e controlla `logs/main.log`. Non condividere credenziali, cookie o log non revisionati.

## Sessione bloccata

Usa **Ricarica sessione**, verifica l'URL ufficiale e completa il login nell'account corretto. Field Station limita i crash ripetuti e usa backoff nelle connessioni perse.

## Sono disconnesso

Accedi separatamente in ogni tab. Twitch/Kick richiede l'accesso dentro la partizione dell'account corrispondente e il pulsante **Show stream**.

## Memoria alta

1. Seleziona Balanced o Ultra Eco.
2. Ibera le farm inutilizzate.
3. Usa Lite per Stream Farm.
4. Apri Resource Monitor e usa **Trim RAM now**.
5. Riduci il limite dei canali.
6. Attiva RAM Guard.

## Stream Not live o Signed out

**Not live** significa che la pagina o la playlist HLS non ha confermato lo stato live. **Signed out** richiede l'accesso dalla finestra stream. Una sfida anti-bot può far passare automaticamente Lite a Browser.

## Aggiornamenti

- Windows: aggiornamento automatico GitHub
- Linux: aggiornamento da AppImage
- macOS: download manuale del DMG/ZIP
