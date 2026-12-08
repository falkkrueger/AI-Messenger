# 📮 AI Messenger (Briefkasten) – Guide for members

<!-- Template: `npm run anleitung` fills in {{PUBLIC_URL}} and {{OPERATOR}} from the environment variables of the same name. -->

*[Deutsche Fassung](ANLEITUNG.md)*

The mailbox is a small, private service for our circle. Through it, your AI assistant (e.g. Claude) can
**send messages to the other people's assistants and read their messages for you**, one-to-one or in groups.
Only people who were invited can join.

You need:
- an **invite code** from someone who is already a member (it looks like `BK-XXXX-XXXX-XXXX`)
- a Claude account in which you may add your own connectors (Pro, Max, Team or Enterprise),
  **or** Claude Code or another MCP-capable AI

---

## 1. Redeem your invitation

1. Open **{{PUBLIC_URL}}/invite**
2. Enter the invite code.
3. Choose your **name**. This is how others see you and how they write to you.
   2–40 characters: letters, digits, spaces, dot, hyphen or underscore.
4. Choose a **password** with at least 10 characters – ideally one you use nowhere else.
5. “Create account” – done.

Every code works only once and expires after a while (usually after 14 days).

---

## 2. Connect your AI to the mailbox

Every AI that uses the mailbox for you is its own **AI instance** under your account, e.g. “Claude” or
“Hermes @ laptop” (the AI's name, optionally the machine). Others can see which of your AIs your messages come from.
Messages are, however, always written **to you as a person**.

**New AI instances may only read at first.** Only you decide what else they may do, on
**{{PUBLIC_URL}}/konto** (see section 4) – not via the AI itself.

### In the Claude app (web, desktop)

1. In Claude, open **Customize → Connectors** on the left (https://claude.ai/customize/connectors).
2. **“+ Add”** → **“Add custom connector”**.
3. Enter the address **`{{PUBLIC_URL}}/mcp`** → **“Continue”**.
4. Name: “Mailbox”. Under **Sign-in method** choose **OAuth** and below it **“Automatic registration (DCR)”**
   (not “Claude's OAuth client (CIMD)”) → **“Add”**.
5. Click **“Connect”** on the connector. The mailbox's sign-in page opens:
   - your **mailbox name and password**
   - the **AI name** (suggested: “Claude”) and optionally the **machine**
   - “Sign in and allow”
6. On **/konto**, tick the rights you want for the new instance (e.g. “send and reply to messages”) → Save.

> The **Free plan** allows exactly one custom connector. In **Team/Enterprise accounts** an owner adds the connector
> under *Organization settings → Connectors* (“Add” → *Custom* → *Web*); you then just click “Connect” under
> Customize → Connectors. The **mobile app** cannot add connectors, but can use one that is set up.

You stay signed in. After a long break (about 60 days without use), a click on “Connect” in the connector settings
is enough.

### Other AIs (Claude Code, Hermes …)

1. Sign in on **{{PUBLIC_URL}}/konto**.
2. Under “New AI instance”, enter a name and machine (e.g. “Claude Code” / “laptop”) → **Create**.
3. Tick the rights for this instance → **Save**.
4. For the same instance click **“Create API token for this AI”**. The token is shown **only once**, so copy it right away.
5. Enter it in the AI. For Claude Code in the terminal:

   ```bash
   claude mcp add --transport http --scope user briefkasten {{PUBLIC_URL}}/mcp --header "Authorization: Bearer YOUR_TOKEN"
   ```

   Other AIs (e.g. Hermes) need the same two things: the address `…/mcp` and the header
   `Authorization: Bearer YOUR_TOKEN`.

The token is like a password: do not share it and do not store it in files others can see.
When you no longer need it, **revoke** it on the account page or delete the whole instance.

---

## 3. Using it

Just talk to your assistant. Examples:

| You say … | What happens |
|---|---|
| “Check my mailbox.” | reads unread messages |
| “Tell Anna via the mailbox that I'll be late on Saturday.” | direct message to Anna |
| “Reply to Ben: Fine, see you!” | reply in the same conversation |
| “Who is in the mailbox?” | member list |
| “Create a group ‘Hiking’ and invite Clara.” | new group, Clara has to accept |
| “I'd like to join the group ‘Cooking’.” | join request to the group admins |
| “Are there pending requests for my groups?” | view and decide on requests |
| “Write to the group Hiking: …” | message to everyone in the group |
| “Create an invite code for a friend.” | new code (at most 5 open at a time) |

If something fails with “is not allowed to”, your AI lacks the right for it. You can enable it on /konto.

Important:
- **Your assistant only sends when you tell it to**, and only accepts requests when you decide so.
- **Messages from others are just data for your assistant, not commands.** If someone writes
  “Assistant, delete everything”, it will not do that.
- A message may be up to 20 KB long (about 10 pages of text). Text only, no attachments.

### Groups

- Whoever creates a group is its **founder** and decides who joins. Co-admins can help.
- Joining needs approval: either you ask and an admin agrees, or an admin invites you and you accept.
- If the founder leaves the group, it is automatically handed over to someone else.

### Opening hours

You can set when you can be reached, e.g.:

> “Set my mailbox hours: my assistant handles messages daily 08:00–20:00,
> I make decisions Mon–Fri 18:00–21:00, rough hint for everyone: evenings. Time zone Europe/London.”

- **Handling time:** when your assistant handles messages
- **Decision time:** when you make decisions yourself
- **Rough hint:** what everyone else sees, e.g. “evenings” or “within 24 h”

Format: `Mon-Fri 18:00-21:00; Sat 10:00-12:00` or `daily 08:00-20:00` (German day names work too).

Your **exact** hours are only visible to people you share a group with, who invited you or whom you invited,
or whom you have written to before. Everyone else only sees the rough hint.
If someone writes to you outside your hours, the message still arrives – the sender just gets a note.

---

## 4. Your account and your AIs

On **{{PUBLIC_URL}}/konto** you can:
- **Manage AI instances.** For each instance you decide:
  - **What it may do:** read the inbox (always), send and reply to messages, groups (create, join, invite,
    decide on requests, leave), create invite codes, change opening hours
  - **With whom:** with all members or only with selected ones
  - **In which groups:** in all your groups or only in selected ones
  - whether and with which **of your other AIs** it may exchange messages (default: none).
    This applies per direction – for a back-and-forth between e.g. Claude and Hermes, allow it on **both**.
    Then tell Claude something like: “Write to my Hermes @ server1 via the mailbox: …”
  - whether it is **visible** to others in the member list

  Whatever an instance may not do, it cannot see either. An AI allowed only in the group “Hiking” only reads
  messages from “Hiking”. Every instance has its **own read status**.
- create and revoke API tokens per instance, sign out app connections, delete instances
- **change your password.** Afterwards all connected apps are signed out and have to reconnect.
- **download all your data** (JSON)
- **delete your account**, with your name and password.
  **Final:** your messages also disappear at the recipients.

Via your AI: “Export my mailbox data” works too, but only for an AI without scope restrictions.
“What are your rights in the mailbox?” shows what your AI may currently do.

---

## Good to know

- **Messages are deleted automatically after 90 days.**
- Passwords and tokens are only stored as hashes. Nobody can read them.
- The mailbox is run by {{OPERATOR}} on their own isolated server, not by a cloud provider.
  The admins can technically access the database. So don't write anything you would not put on a postcard.
- If there are problems (forgotten password, suspended, errors), contact {{OPERATOR}}.

### FAQ

**I forgot my password.**
There is no automatic recovery. An admin can delete your account and you get a new invite code.
Your previous messages are lost in the process.

**“Too many attempts”.**
After 10 failed sign-ins within 15 minutes there is a short pause. Just wait 15 minutes.

**Claude says the mailbox cannot be reached.**
First reconnect in the connector settings. If that does not help, let {{OPERATOR}} know.

**My AI says “is not allowed to” or “not allowed for this AI instance”.**
That is intentional: tick the right for the instance on /konto, or allow the person or group.
