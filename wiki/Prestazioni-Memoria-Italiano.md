# Prestazioni e memoria

## Profili

- **Performance**: velocità massima e limite Grid 30 FPS.
- **Balanced**: predefinito, 15 FPS in Grid e 5 FPS fuori focus.
- **Ultra Eco**: 5 FPS in Grid e 1 FPS fuori focus.

## Ibernazione

L'ibernazione scarica il renderer ma conserva il login su disco. Usa **Hibernate** su una scheda o **Hibernate farms** per tutte le farm.

## Resource Monitor

![Monitor risorse completo](https://raw.githubusercontent.com/SoletherPy/PokeIdleFieldStation/main/docs/images/full-resource-monitor-it.png)

Il Resource Monitor mostra memoria per processo, CPU, storage delle partition, Stream Farm e cache. Include **Trim RAM now** e **Clear all caches**.

## RAM Guard

Può notificare, liberare memoria o ibernare le farm quando viene superata una soglia configurata.

## Watchdog

Il watchdog anti-OOM è opzionale. Controlla solo slot nascosti, usa cooldown e limiti giornalieri e può effettuare un soft-reload dei renderer corrotti.
