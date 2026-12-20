# Dashboard e layout

![Dashboard completa](https://raw.githubusercontent.com/SoletherPy/PokeIdleFieldStation/main/docs/images/full-dashboard.png)

## Dashboard

La Dashboard mostra sessioni attive, memoria cliente, profilo prestazioni e schede dei quattro account. Ogni scheda può aprire la tab, avviare la sessione, ibernarla, ricaricarla o aprire Route Scout.

## Layout

![Layout 2×2 completo](https://raw.githubusercontent.com/SoletherPy/PokeIdleFieldStation/main/docs/images/full-grid.png)

- **2×2**: quattro account in un'unica vista.
- **Focus**: uno slot principale e gli altri account in una striscia.
- **1×2**: due slot selezionati affiancati.

Ogni layout può essere cambiato dalla sidebar o dalle impostazioni. Le viste native mantengono i login e evitano ricaricamenti inutili.

## Command Palette

Premi `Ctrl+K` su Windows/Linux o `Cmd+K` su macOS. Puoi cercare azioni, aprire pagine, cambiare layout o avviare i controlli di memoria.

## Recupero

Usa **Reload Session** per un account bloccato. Il client tenta un backoff automatico fino alla soglia di tre crash in dieci minuti.
