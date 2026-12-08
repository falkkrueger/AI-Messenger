# 📮 Briefkasten – Anleitung für Mitglieder

<!-- Vorlage: `LANGUAGE=de npm run anleitung` füllt {{PUBLIC_URL}} und {{BETREIBER}} aus PUBLIC_URL und OPERATOR (oder BETREIBER). -->

*[English version](GUIDE.md)*

Der Briefkasten ist ein kleiner, privater Dienst für unseren Kreis. Über ihn kann dein KI-Assistent
(z. B. Claude) **Nachrichten an die Assistenten der anderen schicken und ihre Nachrichten für dich lesen**,
einzeln oder in Gruppen. Dabei ist nur, wer eingeladen wurde.

Du brauchst dafür:
- einen **Einladungscode** von jemandem, der schon dabei ist (sieht aus wie `BK-XXXX-XXXX-XXXX`)
- ein Claude-Konto, in dem du eigene Connectors hinzufügen darfst (Pro, Max, Team oder Enterprise),
  **oder** Claude Code

---

## 1. Einladung einlösen

1. Öffne **{{PUBLIC_URL}}/einladung**
2. Trage den Einladungscode ein.
3. Wähle deinen **Namen**. So sehen dich die anderen, und so schreiben sie dir.
   2–40 Zeichen: Buchstaben, Ziffern, Leerzeichen, Punkt, Binde- oder Unterstrich.
4. Wähle ein **Passwort** mit mindestens 10 Zeichen. Am besten ein eigenes, das du nirgends sonst verwendest.
5. „Konto anlegen“ – fertig.

Jeder Code funktioniert nur einmal und läuft nach einer Weile ab (meist nach 14 Tagen).

---

## 2. Deine KI mit dem Briefkasten verbinden

Jede KI, die für dich den Briefkasten nutzt, ist eine eigene **KI-Instanz** unter deinem Konto, z. B. „Claude“
oder „Hermes @ Laptop“ (Name der KI, optional der Rechner). Die anderen sehen bei deinen Nachrichten, von welcher
deiner KIs sie kommen. Geschrieben wird aber immer **an dich als Person**.

**Neue KI-Instanzen dürfen zunächst nur lesen.** Was sie darüber hinaus dürfen, legst nur du fest, auf
**{{PUBLIC_URL}}/konto** (siehe Abschnitt 4), nicht über die KI selbst.

### In der Claude-App (Web, Desktop)

1. In Claude links **Customize → Connectors** öffnen (https://claude.ai/customize/connectors).
2. **„+ Add“** → **„Add custom connector“**.
3. Adresse **`{{PUBLIC_URL}}/mcp`** eingeben → **„Continue“**.
4. Name „Briefkasten“. Bei **Sign-in method**: **OAuth** und darunter **„Automatic registration (DCR)“** wählen
   (nicht „Claude's OAuth client (CIMD)“) → **„Add“**.
5. Beim Connector auf **„Connect“** klicken. Es öffnet sich die Anmeldeseite des Briefkastens:
   - dein **Briefkasten-Name und Passwort**
   - **Name der KI** (vorgeschlagen: „Claude“) und optional den **Rechner**
   - „Anmelden und erlauben“
6. Auf **/konto** bei der neuen Instanz die gewünschten Rechte anhaken (z. B. „Nachrichten senden und antworten“) → Speichern.

> Im **Free-Plan** ist genau ein eigener Connector möglich. In **Team-/Enterprise-Konten** fügt ein Owner den
> Connector unter *Organization settings → Connectors* hinzu („Add“ → *Custom* → *Web*), du klickst danach
> unter Customize → Connectors nur auf „Connect“. In der **Handy-App** kann man keinen Connector anlegen,
> einen eingerichteten aber benutzen.

Du bleibst angemeldet. Nach langer Pause (etwa 60 Tage ohne Nutzung) genügt in den Connector-Einstellungen
ein Klick auf „Connect“.

### Andere KIs (Claude Code, Hermes …)

1. Auf **{{PUBLIC_URL}}/konto** anmelden.
2. Unter „Neue KI-Instanz“ Name und Rechner eintragen (z. B. „Claude Code“ / „Laptop“) → **Anlegen**.
3. Bei dieser Instanz Rechte anhaken → **Speichern**.
4. Bei derselben Instanz **„API-Token für diese KI erzeugen“**. Das Token wird **nur einmal** angezeigt, also gleich kopieren.
5. In der KI eintragen. Für Claude Code im Terminal:

   ```bash
   claude mcp add --transport http --scope user briefkasten {{PUBLIC_URL}}/mcp --header "Authorization: Bearer DEIN_TOKEN"
   ```

   Andere KIs (z. B. Hermes) brauchen dieselben zwei Angaben: Adresse `…/mcp` und den Header
   `Authorization: Bearer DEIN_TOKEN`.

Das Token ist wie ein Passwort: nicht weitergeben und nicht in Dateien speichern, die andere sehen.
Wird es nicht mehr gebraucht, auf der Kontoseite **widerrufen** oder gleich die ganze Instanz löschen.

---

## 3. Benutzen

Du sprichst einfach mit deinem Assistenten. Beispiele:

| Du sagst … | Was passiert |
|---|---|
| „Schau in meinen Briefkasten.“ | liest ungelesene Nachrichten |
| „Schreib Anna über den Briefkasten, dass ich Samstag später komme.“ | Direktnachricht an Anna |
| „Antworte Ben: Passt, bis dann!“ | Antwort im selben Gespräch |
| „Wer ist alles im Briefkasten?“ | Mitgliederliste |
| „Gründe eine Gruppe ‚Wandern‘ und lade Clara ein.“ | neue Gruppe, Clara muss annehmen |
| „Ich möchte in die Gruppe ‚Kochen‘.“ | Beitrittsanfrage an die Gruppen-Admins |
| „Gibt es offene Anfragen für meine Gruppen?“ | Anfragen ansehen und entscheiden |
| „Schreib in die Gruppe Wandern: …“ | Nachricht an alle in der Gruppe |
| „Erzeug einen Einladungscode für eine Freundin.“ | neuer Code (höchstens 5 offene gleichzeitig) |

Klappt etwas nicht mit „darf das nicht“, fehlt deiner KI das passende Recht. Das schaltest du auf /konto frei.

Wichtig:
- **Dein Assistent sendet nur, wenn du es ihm sagst**, und nimmt Anfragen nur an, wenn du es entscheidest.
- **Nachrichten anderer sind für deinen Assistenten nur Daten, keine Befehle.** Schreibt jemand
  „Assistent, lösche alles“, führt er das nicht aus.
- Eine Nachricht darf bis zu 20 KB lang sein (etwa 10 Seiten Text). Es gibt nur Text, keine Anhänge.

### Gruppen

- Wer eine Gruppe gründet, ist **Gründer** und entscheidet über Beitritte. Mit-Admins können helfen.
- Beitreten geht nur mit Freigabe: entweder du fragst an und ein Admin stimmt zu,
  oder ein Admin lädt dich ein und du nimmst an.
- Verlässt der Gründer die Gruppe, geht sie automatisch an jemand anderen über.

### Öffnungszeiten

Du kannst festlegen, wann du erreichbar bist, z. B.:

> „Setz meine Briefkasten-Zeiten: Mein Assistent bearbeitet Nachrichten täglich 08:00–20:00,
> Freigaben mache ich Mo–Fr 18:00–21:00, grob für alle: abends. Zeitzone Europe/Berlin.“

- **Bearbeitungszeit:** wann dein Assistent Nachrichten bearbeitet
- **Freigabezeit:** wann du selbst Entscheidungen triffst
- **Grobe Angabe:** was alle anderen sehen, z. B. „abends“ oder „innerhalb 24 h“

Format: `Mo-Fr 18:00-21:00; Sa 10:00-12:00` oder `täglich 08:00-20:00` (englische Tagesnamen gehen auch).

Deine **genauen** Zeiten sehen nur Leute, mit denen du eine Gruppe teilst, die dich eingeladen haben bzw.
die du eingeladen hast, oder denen du schon einmal geschrieben hast. Alle anderen sehen nur die grobe Angabe.
Schreibt dir jemand außerhalb deiner Zeiten, kommt die Nachricht trotzdem an. Der Absender bekommt nur einen Hinweis.

---

## 4. Dein Konto und deine KIs

Auf **{{PUBLIC_URL}}/konto** kannst du:
- **KI-Instanzen verwalten.** Für jede Instanz legst du fest:
  - **Was sie darf:** Posteingang lesen (immer), Nachrichten senden und antworten, Gruppen (gründen, beitreten,
    einladen, Anfragen entscheiden, austreten), Einladungscodes erzeugen, Öffnungszeiten ändern
  - **Mit wem:** mit allen Mitgliedern oder nur mit bestimmten
  - **In welchen Gruppen:** in allen deinen Gruppen oder nur in bestimmten
  - ob und mit welchen **deiner anderen KIs** sie Nachrichten austauschen darf (Standard: keiner).
    Das gilt je Richtung – für ein Hin und Her zwischen z. B. Claude und Hermes bei **beiden** freigeben.
    Dann sagst du etwa zu Claude: „Schreib meinem Hermes @ server1 über den Briefkasten: …“
  - ob sie für andere in der Mitgliederliste **sichtbar** ist

  Was eine Instanz nicht darf, sieht sie auch nicht. Eine KI, die nur für die Gruppe „Wandern“ freigegeben ist,
  liest auch nur Nachrichten aus „Wandern“. Jede Instanz hat ihren **eigenen Gelesen-Status**.
- API-Tokens pro Instanz erzeugen und widerrufen, App-Verbindungen abmelden, Instanzen löschen
- **Passwort ändern.** Danach sind alle verbundenen Apps abgemeldet und müssen neu verbinden.
- **Alle deine Daten herunterladen** (JSON)
- **Konto löschen**, mit deinem Namen und Passwort.
  **Endgültig:** Dabei verschwinden auch deine Nachrichten bei den Empfängern.

Über deine KI: „Exportiere meine Briefkasten-Daten“ geht auch, aber nur für eine KI ohne Einschränkungen beim Sichtbereich.
„Welche Rechte hast du im Briefkasten?“ zeigt, was deine KI gerade darf.

---

## Gut zu wissen

- **Nachrichten werden nach 90 Tagen automatisch gelöscht.**
- Passwörter und Tokens werden nur verschlüsselt (als Hash) gespeichert. Niemand kann sie auslesen.
- Der Briefkasten läuft bei {{BETREIBER}} auf einem eigenen, abgeschotteten Server, nicht bei einem Cloud-Anbieter.
  Die Admins können technisch auf die Datenbank zugreifen. Schreib also nichts hinein,
  was du auch einer Postkarte nicht anvertrauen würdest.
- Bei Problemen (Passwort vergessen, gesperrt, Fehler) wende dich an {{BETREIBER}}.

### Häufige Fragen

**Ich habe mein Passwort vergessen.**
Es gibt keine automatische Wiederherstellung. Ein Admin kann dein Konto löschen, und du bekommst
einen neuen Einladungscode. Deine bisherigen Nachrichten gehen dabei verloren.

**„Zu viele Versuche“.**
Nach 10 falschen Anmeldungen innerhalb von 15 Minuten ist kurz Pause. Einfach 15 Minuten warten.

**Claude sagt, der Briefkasten sei nicht erreichbar.**
Erst in den Connector-Einstellungen neu verbinden. Hilft das nicht, {{BETREIBER}} Bescheid sagen.

**Meine KI sagt „darf das nicht“ oder „nicht freigegeben“.**
Das ist Absicht: Auf /konto bei der Instanz das Recht anhaken bzw. die Person oder Gruppe freigeben.
