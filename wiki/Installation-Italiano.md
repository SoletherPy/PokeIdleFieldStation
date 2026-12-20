# Installazione

## Requisiti

- Release precompilate: nessun Node.js o Git
- Avvio da sorgente: Node.js 22+ e npm
- Windows/Linux: aggiornamenti tramite GitHub Releases
- macOS: aggiornamento manuale

## Windows

1. Scarica il setup `.exe` dall'ultima [GitHub Release](https://github.com/SoletherPy/PokeIdleFieldStation/releases).
2. Esegui il programma; puoi creare collegamenti Menu Start/Desktop.
3. Avvia Field Station e accedi separatamente a ogni account.

Il setup è attualmente unsigned. SmartScreen può mostrare un avviso. Verifica SHA-256 e attestazione GitHub prima dell'installazione.

## macOS

1. Scarica la DMG `x64` per Intel o `arm64` per Apple Silicon.
2. Sposta l'app in Applicazioni.
3. Approva l'app in Privacy e Sicurezza se necessario.

Le versioni macOS sono unsigned e richiedono aggiornamento manuale.

## Linux

```bash
chmod +x PokeIdle-Field-Station-*.AppImage
./PokeIdle-Field-Station-*.AppImage
```

## Da sorgente

```bash
git clone https://github.com/SoletherPy/PokeIdleFieldStation.git
cd PokeIdleFieldStation
npm ci
npm start
```

## Percorsi dati

| Sistema | Percorso |
| --- | --- |
| Windows | `%APPDATA%\PokeIdleFarmManager\` |
| macOS | `~/Library/Application Support/PokeIdleFarmManager/` |
| Linux | `~/.config/PokeIdleFarmManager/` |

Non cancellare la cartella dati se vuoi conservare i login.
