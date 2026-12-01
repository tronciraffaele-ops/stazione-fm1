# Stazione FM-1

Una pagina per cambiare il firmware dell'M-VAVE FM-1 dal telefono (Chrome su Android, o Chrome/Edge sul computer):
copia le scene del firmware che c'è, carica quello scelto, rimette le sue scene. Si installa come icona e funziona
anche senza internet.

- `index.html`, `stazione.js`, `sw.js`: la pagina.
- `fm1ota.js`, `fm1pkg.js`, `fm1ports.js`: da fm1-base (Charles Vestal, Leo Kuroshita, Chris Farrell), MPL-2.0.
- `fm1backup.js`: il protocollo di backup di fm1-base (web/backup/index.html) tolto come modulo, MPL-2.0.
- `firmware/`: i pacchetti e `elenco.json`, l'elenco con le famiglie di scene.
  - SCINTILLA e noctis-bt: basati su FRASIL (Styves Goupil) e fm1-base, MPL-2.0.

Licenza: MPL-2.0 (vedi `LICENSE-fm1-base`). Nessuna garanzia: prima di cambiare firmware la pagina copia le scene,
ma tieni anche una copia sul computer.
