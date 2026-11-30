# SplitMate

## Česky

SplitMate je webová aplikace pro sdílení skupinových výdajů a jejich jednoduché vyrovnání. Výdaje a skupiny se ukládají do Firebase. Skupinu může přes sdílený odkaz prohlížet kdokoliv; pro vytváření skupin a přidávání či úpravy výdajů je potřeba přihlášený účet. Přihlásit se lze uživatelským jménem a heslem; aplikace k uživatelskému jménu doplní `@splitmate.com`.

### Struktura projektu

- `index.html` obsahuje HTML rozhraní aplikace.
- `styles.css` obsahuje vlastní styly nad Tailwind CSS.
- `tailwind.config.js` obsahuje konfiguraci Tailwindu načítanou přímo v prohlížeči.
- `src/app.js` je vstupní modul aplikace a obsahuje aplikační logiku včetně Firebase.
- `src/translations.js` obsahuje české a anglické texty rozhraní.

### Hlavní funkce

- Skupiny s vlastní měnou a seznamem členů.
- Záznam výdajů včetně plátce, data, kategorie a rozdělení mezi členy; nový výdaj začíná výběrem členů a poslední výběr lze rychle zopakovat. Podporována je i cizí měna.
- Volba měnového režimu skupiny: přepočet do hlavní měny, nebo samostatné dluhy v jednotlivých měnách. Režim lze později změnit; dosavadní výdaje se přepočítají z původních částek.
- Přehled čistých zůstatků a návrh plateb, které skupinu vyrovnají, po jednotlivých měnách, pokud je zapnut samostatný režim.
- Zaznamenání částečné platby s vlastním popisem, částkou a měnou; částka je omezena aktuální výší navrženého dluhu.
- Vyrovnání může dlužník odeslat k potvrzení věřiteli; věřitel může platbu potvrdit nebo vyrovnat dluh rovnou. Čekající platby se rezervují a sníží dostupný dluh do potvrzení.
- Záznam historie změn jednotlivých výdajů a možnost zaznamenat provedenou platbu.
- Správci mohou deaktivovat člena s vyrovnaným zůstatkem. Jeho výdaje a historické bilance zůstávají zachované; při pozdějším přidání stejného jména lze člena znovu aktivovat.
- Při výpadku cloudu se změny výdajů a vyrovnání uloží do místní fronty. Po obnovení připojení je lze nahrát tlačítkem ve skupině; při dalším ukládání aplikace nabídne nejprve synchronizaci čekajících změn a potom odešle i novou změnu. Pokud se výdaj mezitím změnil, aplikace zobrazí autora poslední cloudové změny a nabídne zachování místní nebo cloudové verze. Fronta je uložená pouze v daném prohlížeči a zařízení.
- Statistiky skupiny: výdaje podle kategorie, částky zaplacené jednotlivými členy a aktuální bilance.
- Skupinové i osobní statistiky obsahují koláčový graf výdajů podle kategorie a vývoj útraty za uživatelsky zvolené období.
- V záhlaví skupiny se vedle hlavní měny zobrazuje celková útrata; kliknutím na ni se rozbalí částky v jednotlivých měnách.
- Historie akcí celé skupiny na samostatné stránce a osobní historie člena.
- Statistiky člena: zaplacené částky, jeho podíly na výdajích, počet souvisejících výdajů, bilance a kategorie.
- Filtrování seznamu výdajů podle posledních X dní nebo vlastního rozsahu od–do; stránkováním lze přejít přímo na zadanou stránku a historie otevře výdaj na správné stránce.
- Dlaždice s navrženými platbami a čistými bilancemi lze sbalit a rozbalit.
- Export skupiny do ZIP zálohy včetně historie výdajů; zálohu (ZIP i starší JSON) může importovat pouze admin, který při importu zvolí název skupiny. Při importu historie Firebase zaznamená aktuální účet a čas importu. Aktuální výdaje lze exportovat do CSV.
- Nové skupiny ukládají každý výdaj samostatně. Výchozí doba, po kterou může autor výdaj upravit, je sedm dní; správce skupiny ji může v **Správě skupiny** nastavit v minutách od 1 minuty do 30 dní. Změna se ihned uplatní i na již vytvořené aktivní výdaje. Po uplynutí doby může výdaj upravovat pouze správce skupiny nebo admin. Správce může ručně archivovat starší výdaje. Archiv se dělí podle roku vytvoření (UTC) do dokumentů s limitem 800 KiB; při naplnění se vytvoří další část (`_2`, `_3` atd.). Archivaci není nutné spouštět přesně při dosažení limitu úprav. Záloha importovaná adminem se ukládá rovnou do archivu. Starší existující skupiny se automaticky nemigrují; kvůli bezpečnostním pravidlům mohou jejich výdaje upravovat pouze správci/admini.
- Export CSV s navrženými platbami. Tento CSV soubor může importovat jako novou skupinu pouze admin; každá platba se založí jako výdaj s datem exportu.
- Exporty se standardně ukládají pod názvem obsahujícím skupinu a čas; podržením levého Alt při exportu otevřete dialog pro výběr názvu a umístění.
- Česká a anglická lokalizace a tmavý režim.

### Stručný návod

1. Přihlaste se uživatelským jménem a heslem SplitMate. K uživatelskému jménu se automaticky doplní `@splitmate.com`; případně můžete zadat celou e-mailovou adresu. Pokud účet nemáte, obraťte se na správce aplikace.
2. Vytvořte skupinu, zadejte její název, měnu a alespoň dva členy.
3. Sdílejte odkaz na skupinu. Ostatní si ji mohou prohlížet; přidávání a úpravy výdajů vyžadují přihlášení. Členy skupiny mohou přidávat a deaktivovat pouze správci.
4. Při vytváření skupiny zvolte, zda se výdaje mají přepočítávat na hlavní měnu, nebo zda se mají dluhy vést v každé měně zvlášť. Nastavení může později změnit správce skupiny v **Správě skupiny**.
5. Přes **Přidat výdaj** zadejte popis, částku, plátce a způsob rozdělení.
6. V přehledu **Kdo komu dluží** najdete navržené platby. Tlačítkem **Vyrovnat** otevřete formulář, kde zvolíte popis, částku a měnu platby; lze zaznamenat i částečné vyrovnání.
7. V horní části skupiny otevřete **Statistiky**, **Historii** nebo vyberte export. Kliknutím na jméno člena v záhlaví zobrazíte nabídku jeho statistik a osobní historie. **ZIP zálohu** lze importovat jako novou skupinu s vlastním názvem; **Vyrovnání CSV** vytvoří skupinu s navrženými platbami.

### Nasazení pravidel Firebase

Pravidla Firestore jsou v souboru `firebase.rules` a Firebase CLI je nasadí z kořenové složky projektu:

```sh
firebase deploy --only firestore:rules --project splitmate-friends
```

## English

SplitMate is a web app for sharing group expenses and settling balances. Groups and expenses are stored in Firebase. Anyone with a group link can view it; a signed-in account is required to create groups or add and edit expenses. Sign in with a username and password; the app appends `@splitmate.com` to a username.

### Key features

- Groups with a configurable currency and member list.
- Expense records with a payer, date, category, and member splits; new expenses default to selecting members, and the last selection can be reused. Foreign currencies are supported.
- A group currency mode: convert expenses to the main currency or track debts separately for each currency. Group managers can change the mode later; past expenses are recalculated from their original amounts.
- Net member balances and suggested transfers, shown separately by currency when that mode is selected.
- Partial settlement payments with a custom description, amount, and currency, capped at the current suggested debt.
- A debtor can submit a settlement for creditor confirmation; a creditor can confirm it or record it directly. Pending settlements reserve their amount until confirmed.
- Per-expense change history and the ability to record a completed settlement payment.
- Group managers can deactivate a member whose balance is settled. Their expenses and historical balances are preserved; adding the same name later can reactivate the existing member.
- If the cloud is unavailable, expense and settlement changes are kept in a local queue. Upload them with the group button after reconnecting; when saving another change, the app offers to sync the queue first and then uploads the new change. If an expense changed meanwhile, the app shows who last changed the cloud version and lets you choose which version to keep. The queue is stored only in that browser and on that device.
- Group statistics for spending by category, amounts paid by each member, and current balances.
- Group and member statistics include a category pie chart and a spending-over-time chart for a user-selected date range.
- The group header shows total spending beside the main currency; click it to see totals in each currency.
- A dedicated group activity history page and a personal history for each member.
- Member statistics for amounts paid, expense shares, related expense count, balance, and categories.
- Filter the expense list by the last X days or a custom date range; jump directly to a page, and open historical expenses on their correct page.
- Collapse or expand the suggested payments and net balance cards.
- ZIP group backups including expense history; only a site admin can import a backup (ZIP or older JSON) and choose the group name. Imported history is attributed to the importing account and import time by Firebase. Current expenses can also be exported as CSV.
- New groups store each expense in an individual document. The creator's edit window defaults to seven days; a group manager can set it in **Manage Group** from one minute to 30 days. Changes apply immediately to existing active expenses as well. After the window expires, only a group manager or site admin can edit an expense. Managers can manually archive eligible expenses. Archives are split by creation year (UTC) into documents capped at 800 KiB, with additional chunks (`_2`, `_3`, etc.) as needed. Archiving does not need to run exactly when the edit window expires. Admin-imported backups go directly into the archive. Existing older groups are not migrated automatically; their expenses can only be edited by managers/admins under the security rules.
- A settlement CSV export that only a site admin can import as a new group. Each suggested payment becomes an expense dated on the export date.
- Exports use a group-and-timestamp filename by default; hold the left Alt key while exporting to open the Save As picker.
- Czech and English localization and a dark theme.

### Quick start

1. Sign in with your SplitMate username and password. The app automatically appends `@splitmate.com`; you can also enter the full email address. Contact the app administrator if you need an account.
2. Create a group with a name, currency, and at least two members.
3. Share the group link. Other people can view the group; signing in is required to add or edit expenses. Only group managers can add or deactivate members.
4. When creating the group, choose whether to convert expenses to its main currency or track debts separately by currency. A group manager can change this later in **Manage Group**.
5. Select **Add Expense** to enter a description, amount, payer, and split.
6. Check **Who Owes Whom** for suggested transfers. **Settle Up** opens a form to choose a description, amount, and currency; partial payments are supported.
7. Open **Statistics**, **History**, or choose an export from the group header. Click a member's name in the group header to view their statistics or personal history. Import a **ZIP backup** as a new group with a name of your choice, or use a **Settlement CSV** to create a group containing the suggested payments.

### Deploying Firebase rules

Firestore security rules are stored in `firebase.rules`. From the project root, deploy them with:

```sh
firebase deploy --only firestore:rules --project splitmate-friends
```
