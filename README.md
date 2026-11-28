# SplitMate

## Česky

SplitMate je webová aplikace pro sdílení skupinových výdajů a jejich jednoduché vyrovnání. Výdaje a skupiny se ukládají do Firebase. Skupinu může přes sdílený odkaz prohlížet kdokoliv; pro vytváření skupin a přidávání či úpravy výdajů je potřeba přihlášený účet.

### Hlavní funkce

- Skupiny s vlastní měnou a seznamem členů.
- Záznam výdajů včetně plátce, data, kategorie a rozdělení mezi členy; podporována je i cizí měna.
- Přehled čistých zůstatků a návrh plateb, které skupinu vyrovnají.
- Záznam historie změn jednotlivých výdajů a možnost zaznamenat provedenou platbu.
- Statistiky skupiny: výdaje podle kategorie, částky zaplacené jednotlivými členy a aktuální bilance.
- Export zálohy skupiny do JSON a export aktuálních výdajů do CSV.
- Export CSV s navrženými platbami. Tento CSV soubor lze importovat jako novou skupinu; každá platba se založí jako výdaj s datem exportu.
- Česká a anglická lokalizace a tmavý režim.

### Stručný návod

1. Přihlaste se účtem SplitMate. Pokud účet nemáte, obraťte se na správce aplikace.
2. Vytvořte skupinu, zadejte její název, měnu a alespoň dva členy.
3. Sdílejte odkaz na skupinu. Ostatní si ji mohou prohlížet; přidávání a úpravy vyžadují přihlášení.
4. Přes **Přidat výdaj** zadejte popis, částku, plátce a způsob rozdělení.
5. V přehledu **Kdo komu dluží** najdete navržené platby. Po provedení platby ji můžete zaznamenat tlačítkem **Vyrovnat**.
6. V horní části skupiny otevřete **Statistiky** nebo vyberte export. **Vyrovnání CSV** lze později importovat přes **Import** a tím vytvořit novou skupinu s navrženými platbami.

## English

SplitMate is a web app for sharing group expenses and settling balances. Groups and expenses are stored in Firebase. Anyone with a group link can view it; a signed-in account is required to create groups or add and edit expenses.

### Key features

- Groups with a configurable currency and member list.
- Expense records with payer, date, category, and member splits, including support for foreign currencies.
- Net member balances and suggested transfers to settle the group.
- Per-expense change history and the ability to record a completed settlement payment.
- Group statistics for spending by category, amounts paid by each member, and current balances.
- JSON group backups and CSV exports of current expenses.
- A settlement CSV export that can be imported as a new group. Each suggested payment becomes an expense dated on the export date.
- Czech and English localization and a dark theme.

### Quick start

1. Sign in with a SplitMate account. Contact the app administrator if you need an account.
2. Create a group with a name, currency, and at least two members.
3. Share the group link. Other people can view the group; signing in is required to add or edit expenses.
4. Select **Add Expense** to enter a description, amount, payer, and split.
5. Check **Who Owes Whom** for suggested transfers. After making a transfer, record it with **Settle Up**.
6. Open **Statistics** or choose an export from the group header. Use **Import** with a **Settlement CSV** to create a new group containing the suggested payments.
