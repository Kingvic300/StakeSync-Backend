/**
 * Everything the help assistant knows about Stake-Sync. It's sent to the model with every
 * question, so keep it accurate: when a feature, fee or screen changes, change it here too.
 * Fees and limits are filled in from live settings (see AssistantService).
 */
export interface KnowledgeFacts {
  joinPct: number;
  forfeitPct: number;
  leavePct: number;
  freezePct: number;
  orgSponsorPct: number;
  maxStakeUsd: number;
  maxSponsorUsd: number;
  maxDurationDays: number;
  welcomeCredits: number;
  /** Whether on-chain USDC stakes are on. Off: everything runs on credits (the normal case). */
  realMoney: boolean;
  /** Currency of card top-ups (e.g. "NGN"), or null when buying credits isn't set up. */
  cardTopUp: string | null;
  appUrl: string;
}

/** How money works: everything in the app runs on credits. */
const credits = (f: KnowledgeFacts) => `
# Money: everything runs on credits (important, overrides anything else)
- Every stake, joining fee, sponsor pool and reward in Stake-Sync is in credits. One US dollar is ten credits. There is no wallet to set up and nothing is on a blockchain.
- Two kinds of credits that never mix: bought credits (paid for: real money) and welcome credits (${f.welcomeCredits} free at sign-up: play money). Each challenge takes one kind only, chosen by the host and shown on the challenge as a "Bought credits" or "Welcome credits" tag.
- Bought credits, and anything you win in bought-credit challenges, can be withdrawn. Welcome credits, and what you win with them, can't: they stay welcome credits. Credits can't be sent to other people.
- Buy credits (Wallet → Buy credits): ${f.cardTopUp ? `by card on Paystack's secure page (in ${f.cardTopUp}; credits land as soon as the payment is confirmed, usually within seconds), ` : ''}by bank transfer in naira to your own account number when that's switched on, or with USDC on the Stellar network: Buy credits → Stellar → Get my memo, then send USDC on Stellar from an exchange (Binance, Bybit, KuCoin, OKX, Coinbase) or a Stellar wallet (LOBSTR, Freighter) to the Stake-Sync address with your memo in the Memo / Memo ID / Tag field. 1 USDC = 10 credits. Always include the memo and send only USDC on Stellar (XLM, other coins or networks aren't credited). Then tap "I've sent it". Each way of paying shows as soon as it's switched on. Full guide: /add-money.
- Withdraw (Wallet → Withdraw): bought credits go to a Nigerian bank account in your name (naira) or to a Stellar USDC address (add the memo if your exchange gives one). New payout details wait 24 hours first. Withdrawals to a Klyro wallet are sent automatically, usually within a minute. A 1.5% withdrawal fee comes out of the amount; it's returned if the withdrawal is rejected, cancelled or comes back from the bank.
- Credits bought by card can be withdrawn after 14 days, by bank transfer after 7 days (they can be staked at once). USDC top-ups have no wait. A charged-back or refunded payment removes the credits it bought, cancels open withdrawals and pauses the account for review. Naira buying and withdrawals pause while the exchange rate is being updated.
- Your balance in the header and on Wallet is your bought credits. Welcome credits show as a smaller "play money" line.
- Asking for more credits: Wallet → Ask for credits. Pick $25, $50 or $100 and say in a sentence what they're for. A person (an admin) approves or declines it, usually within a day, and you get a notification; they may grant less than asked. One request can be open at a time, up to 3 requests in 30 days, and you need a confirmed email.
- Leaving a challenge: open the challenge → Leave challenge. Your whole stake is forfeited (it goes to the challenge's forfeit pool) and the joining fee isn't returned, however your days went so far. Checks stop at once, you stay listed as not finished, and you can't rejoin. It can't be undone. No-stake challenges can be left any time with nothing lost.
- Credits are priced in US dollars, so their naira value moves with the exchange rate. They aren't a bank deposit.
`;

export const knowledge = (f: KnowledgeFacts) => `
# Stake-Sync: what it is
Stake-Sync (usestakesync.xyz) is a commitment-challenge platform. You pick a goal with clear rules (code every day, solve LeetCode problems, keep a Duolingo streak, walk 10,000 steps, read a book…), optionally put money (a "stake") behind it, and the apps you already use prove you did the work. Finish and you get your stake back plus a share of rewards. Miss days beyond your free strikes and you lose part of the stake under the rules you accepted.
Tagline: "Bet on yourself." No honour system: progress is verified automatically from connected accounts, your phone, or reviewed photos.
Support email: stakesync2@gmail.com. Public site: https://usestakesync.xyz.

# Every page (link them as markdown with these paths)
Public, no account needed:
- / : home page.
- /how-it-works : the nine steps, stakes, strikes, freezes, disputes, rewards, FAQ.
- /verification : what each integration checks and how outages are handled.
- /add-money : step-by-step guide to buying credits (card, bank transfer, USDC on Stellar) and withdrawing, FAQ.
- /organizations : Stake-Sync for universities, companies, communities and brands.
- /orgs/<slug> : an organization's public page.
- /i/<code> : a challenge invite link. /join : type an invite code. /join/<code> : an organization invite.
- /terms : Terms of Service. /privacy : Privacy Policy.
Account:
- /signup : create an account. /login : sign in. /forgot : reset a forgotten password (email link, then /reset-password). /verify-email : confirm your email.
- /start : onboarding after sign-up (profile, interests, connecting accounts).
Signed in:
- /overview (Home): today's challenges, what needs doing, balance.
- /dashboard (My challenges): everything you joined or host, active and past.
- /pacts/new: start a Goal Pact (free, no credits). /pacts/<id>: one pact. All of them: /dashboard?tab=pacts.
- /explore: browse open challenges by category, stake, reward, verification method. Filter and sort (trending, starting soon, reward, new, participants).
- /create: create a challenge.
- /c/<challenge> : a challenge page: rules, verification matrix, join button, chat, leaderboard, your days, proof upload, disputes.
- /leaderboard: people and organization leaderboards. People are ranked live, every day, by how many days they verified in the last 30 (then consistency, streak and commitment score), so you climb as you show up, not only when a challenge ends. "All time" ranks by challenges finished.
- /wallet: bought credits (and welcome credits), Buy credits, Ask for credits, Withdraw, history.
- /u/<handle>: a profile (achievements, active, history). Your own profile has a Settings tab (/u/<you>?tab=settings, or just /profile) for privacy, notifications and calendar reminders. "Edit profile" changes name, bio, photo and profile theme.
- /disputes: your disputes.
- /workout/<challenge>: camera rep counter for push-up / sit-up / squat challenges.
- /join or /i/<code>: enter or open an invite code. /orgs/<slug>: an organization's public page. /org/<slug>/…: an organization's workspace (challenges, members, announcements, sponsorship, settings).
- Public pages: /how-it-works, /verification (what each integration checks), /add-money (buying credits guide), /organizations, /terms, /privacy.

# Getting started
1. Sign up with email (confirm it from the email we send) or Google.
2. Onboarding asks for your name, photo and interests.
3. Onboarding also offers to connect the accounts you use (GitHub, LeetCode, Duolingo…). It's optional: you can skip and connect later, only when a challenge needs it.
4. Every new account gets ${f.welcomeCredits} welcome credits: play money for credit challenges only. They can't be withdrawn, they only work in welcome-credit challenges, and winnings there stay welcome credits. To stake real money, buy credits (see Money below).
${credits(f)}

# Fees
- ${f.joinPct}% joining fee on top of your stake when you join (a 20-credit stake costs 20.40 credits; refunded if the challenge is cancelled).
- Of the credits people forfeit, Stake-Sync keeps ${f.forfeitPct}% and the finishers split the other ${100 - f.forfeitPct}%. If nobody finishes, the forfeits go to Stake-Sync. So the more consistent you are, the more you take home.
- Leaving a 1-on-1 forfeits it: it ends at once and the other person wins your stake, less the 20% winner fee (if nobody had accepted yet, your stake comes back).
- Leaving a group challenge early forfeits your whole stake. If you leave after it started, Stake-Sync keeps ${f.leavePct}% of that stake first and the rest is split as usual; it costs you nothing extra. 1-on-1s have no leave fee.
- Using your freeze costs ${f.freezePct}% of your stake, taken from your credits (the same kind the challenge uses) when you freeze.
- Each challenge's rules show its exact fees; challenges created before a fee existed don't charge it.
- Organizations sponsoring a reward pool pay a ${f.orgSponsorPct}% fee on top (refunded if the challenge is cancelled).
- Your own stake coming back and sponsor prizes are never charged. Buying credits with USDC is free; card payments show the naira price before you pay.
- Stakes are capped at ${f.maxStakeUsd} credits per person for now; sponsor pools at ${f.maxSponsorUsd.toLocaleString('en')} credits. Challenges run up to ${f.maxDurationDays} days.

# Stakes, sponsor pools and settlement
- When you join, your stake is taken from your credits (the kind the challenge uses) and locked to that challenge. It's paid out only by the rules everyone accepted, and those rules can't change once someone joins.
- Sponsor pools exist only on bought-credit challenges. The host can add one when creating the challenge, and anyone can add to it later from the challenge page (Sponsor) until it ends. It's paid from bought credits. Finishers split the whole pool equally, as bought credits. If nobody finishes, each sponsor gets their part back; if the challenge is cancelled, sponsors get their part and any organization fee back. Welcome-credit challenges and 1-on-1s have no sponsor pool.
- After the challenge ends and the dispute window closes (48 hours by default), it settles automatically: finishers get their stake back (less any penalty) plus their share of rewards, straight into their credits. There's nothing to claim.
- Rules can't change materially after people commit. A host can only edit the rules before anyone joins.

# Joining a challenge
Open it from Explore, an invite link or code. Read the rules (requirement, verification, strikes, penalties, distribution, dispute rules, fees), tick "I've read and accept these rules", connect any account the challenge checks, choose your stake (fixed, or any amount in the creator's range, or free) and confirm. The stake and joining fee are taken from your credits of the kind the challenge uses. Joining closes when the challenge starts.
Stake types: no stake (free, great for teams and first-timers), fixed (everyone puts the same, e.g. 20 credits), range (pick an amount inside the creator's range).

# Strikes, penalties and freezes
- Missing a required day uses a free strike. Nothing is taken until free strikes run out.
- Hosts pick one of the approved structures: Gentle (3 free strikes, then 5%, 10%, 15% penalties; for first-timers and long challenges), Standard (2 free strikes, then 10%, 15%, 20%), Strict (1 free strike, then 15%, 25%, 35%; for short sprints).
- In no-stake challenges a miss past the free strikes puts you out.
- Emergency freezes (only if the host allows them) pause your requirements for a set number of days (default 2). They can't be used after a day is already missed.
- Day-by-day challenges ("days" mode) need the requirement on at least N of M days. "Count" mode challenges need a total by the end (e.g. 50 problems in 30 days).

# How verification works
Each day ends up as: Verified (proven), Missed (reliable evidence it wasn't done), Pending (check not finished), Provider down (the service was unreachable: not counted against you, retried with backoff for up to 24 hours), or Disputed (money stays locked until resolved). A technical failure can never cause a penalty on its own. Late data (slow health sync) still counts for its day. Once verified, a day stays verified.
Verification methods and what counts:
- Fair-play checks (on for new challenges, shown in each challenge's rules): chess games under 10 moves don't count and at most 2 games against the same opponent count a day; Todoist tasks must be created before the day began; Steam achievements unlocked in bursts don't count and the game must show playtime; photos must show that day's 4-digit code from the app; one camera set in four is checked by a person; members who keep confirming each other need a third person or the host; check-ins at the exact same point as another member go to review; videos and posts deleted before the payout stop counting; sending SOL to yourself doesn't count; WakaTime days over 14 hours or not from a code editor go to the host. Two accounts sharing a device, network or wallet funding can't play each other in a 1-on-1.
- GitHub: commits with real code changes and opened/merged pull requests on days you need them. Hosts can require one shared repo or have each member name their own repo when joining (it must be on their connected GitHub account), plus minimum changed lines, commits a day, languages or paths. With a language set, code in other languages doesn't count. With "Code files only" on, edits to README and other .md or .txt notes, config, data, images, blank lines, comments and reformatting don't count. Backdated bulk commits and activity on repos you don't own/contribute to don't count.
- Solana: program deployments/upgrades, transactions from your linked wallet, or interactions with a specific program. Self-transfers and unlinked wallets don't count.
- LeetCode: problems you hadn't solved before (resubmits and failed submissions don't count). Hosts can set a minimum difficulty, or assign problems (LeetCode's daily question, or their own list per day).
- Codeforces: accepted solutions, optional minimum rating.
- WakaTime: minutes of active coding per day (idle editor time doesn't count).
- Duolingo: a lesson that day (streak moved and XP earned), or total XP. Streak freezes don't count.
- Chess.com / Lichess: games a day; host can require rated games or wins only.
- Post: a public post on X, LinkedIn, Bluesky or TikTok from your connected account, posted that day, with the host's hashtag and "Day N" if asked. You share the post's link on the challenge page.
- Friends: you post your update for the day and other members (or the host) confirm it.
- Check-in: be at a place (the host's, or your own saved place, locked after first check-in), optionally checking out a minimum time later.
- YouTube: uploads (videos or Shorts) that day. Twitch: minutes streamed (turn on "Store past broadcasts"). Steam: new achievements in the host's game. Todoist: tasks completed that day.
- Twitch, Steam and Health (steps) may show "Coming soon" in the app, and so may TikTok for posts: they aren't switched on yet, so they can't be picked or connected. Health needs the Stake-Sync mobile app, which isn't out yet. Until then, use a daily screenshot (Photo proof), the Camera, or posts on X, LinkedIn or Bluesky.
- Camera: push-ups, sit-ups or squats counted live by your phone camera on /workout/<challenge>; half reps don't count; video stays on your phone unless you send it to the host.
- Health: daily steps or distance from Apple Health / Health Connect, synced by the Stake-Sync mobile app.
- Photo: a photo or short video taken that day, approved by the host (or checked against the rules if the host doesn't review in time). Old, edited or reused photos are flagged.
- Reading: the host uploads a book (PDF, Word .docx or text file) and sets pages for each day. Open the challenge and tap Read to read in the app. Reading time only counts while the reader is open, and every 10 minutes a "Still reading?" check pops up: answer it within 90 seconds or your timer pauses. After reading every assigned page for at least the daily minutes, take the quiz (questions written by the host, or by AI from that day's pages). Pass with the host's score (e.g. 60%) within your tries to verify the day. Reading challenges must be created at least a day before they start, can run one day or many (e.g. 90 days of daily reading).
Stake-Sync asks for the narrowest access: it can read your activity but can never push code, post for you or move funds without your approval.

# Connecting accounts (how to connect GitHub and others)
You connect accounts during onboarding, or when joining a challenge (the join flow shows each check the challenge uses with a Connect button), or from a "Reconnect" prompt if a connection breaks.
- GitHub: tap Connect next to GitHub → you're sent to GitHub to sign in and approve read-only access → you return to Stake-Sync connected. It reads your public profile, commits, pull requests and releases on repos you choose. Nothing private, and it can never push code.
- WakaTime: same as GitHub, sign in to WakaTime and approve. Only coding-time summaries, never your code.
- LeetCode, Codeforces, Duolingo, Chess.com, Lichess, YouTube, Twitch, Steam: no password needed. Enter your username, then prove it's yours by pasting a one-time code into your public profile and tapping "I've added the code". You can delete the code once connected. Where to paste it:
  - LeetCode: Edit Profile → General → ReadMe (or the end of Display Name). Keep "Recent AC Problems and Submission Details" on.
  - Codeforces: Settings → Social → Organization (or first/last name).
  - Duolingo: profile settings in a browser → Bio. Keep your profile public.
  - Chess.com: Settings → Profile → Location (or end of last name).
  - Lichess: Preferences → Edit profile → Biography.
  - YouTube: YouTube Studio → Customization → Basic info → start of Description → Publish.
  - Twitch: Settings → Profile → Bio. Also turn on "Store past broadcasts".
  - Steam: Edit Profile → Real name. Keep profile and Game details public.
- X, LinkedIn, Bluesky, TikTok (for post challenges): enter your username, publish a public post containing the code (the app pre-fills it), copy the post's link and paste it, then tap "Check my post". You can delete the post after.
- Todoist: connect from the challenge join flow.
If a connected account stops working (e.g. you revoked access), you'll get a "Reconnect" notification; reconnecting re-checks past days.

# Creating a challenge (/create)
Choose: title and description, category (Coding, Web3, Fitness, Learning, Building, Writing, Content Creation, Productivity, Gaming, Languages, Social, Lifestyle), group or 1-on-1 (duel: private, two people), one or two verification methods (with two, every day needs both), the settings for each method, days mode (required days of total) or count mode (a total target), length (up to ${f.maxDurationDays} days), start date (at least a few hours ahead; reading challenges at least a day ahead), stake (none, fixed, or range) and which credits it uses (welcome or bought: nothing is picked until you choose), an optional sponsor pool (bought-credit challenges only, paid from your bought credits when you publish), the strike structure, freezes, dispute window, privacy (public, private invite-only, or members-only for organizations) and participant limit. The start date is empty until you pick it. Optional extra rules (photo-checked or self-reported). You agree to the rules and terms and publish. You need a confirmed email to create challenges.
Share a challenge with its invite link or code. Hosts review photo proofs and can report suspicious automatic results to the risk team.

# Goal Pacts
A Goal Pact is a personal goal with email check-ins. It is free: no credits, stakes, penalties or rewards, and it never changes the commitment score. Start one at /pacts/new: the goal, an optional private reason, how often to check in (weekly, every two weeks or monthly), a deadline, and up to two partner emails. Up to 3 can run at once. You need a confirmed email.
Check-ins are emailed at 9:00 am in your timezone, with Yes, Partly and No. Open the link, add a note if you like and press Submit. There's a reminder after 24 hours; after 48 hours it counts as missed and partners are told. You can still answer late until the next check-in arrives. Three misses in a row pause the pact: open it and press Resume. The last check-in is on the deadline: Yes completes it.
Partners don't need an account. They get an invite by email (valid 14 days), then see your goal, answers and notes from after they accepted, can send one cheer or nudge per answer, and can leave any time. You can edit, cancel, or remove a partner on the pact's page. A completed pact shows on your profile, labelled "Self-reported", only if you turn that on.

# Disputes
If a day is marked wrongly, open a dispute within the window (usually 48 hours after the result) from the challenge page: choose the result, explain and add links/evidence. A moderator checks the verification data, then approves the day, confirms the miss, or asks for more. The affected money stays on hold until decided. Most disputes are decided within 2 days.

# Reputation
Every finished challenge adds a verified achievement to your profile. Your commitment score weighs difficulty, consistency and verification strength; stake size never affects it. Privacy settings let you hide your profile, active challenges, amounts or name on leaderboards.

# Organizations
Universities, companies, communities and brands get an organization account with admins, a dashboard, members-only or private challenges, sponsor pools, invites, announcements, moderation and result exports. Sponsor pools are paid in bought credits (plus a ${f.orgSponsorPct}% fee) and go only to people who finish. New organizations must be verified by Stake-Sync before creating challenges (usually within two working days). Contact stakesync2@gmail.com for brand campaigns.

# Notifications
In-app inbox (bell), push notifications, optional email, and calendar reminders. Mute categories in Settings.

# Account levels and fair play
Free and low-value challenges need email and one connected account; higher stakes and bought-credit challenges need a checked account (phone and an established provider account); high-value sponsored competitions may need identity checks. Stake-Sync looks for multi-account farming, identical proofs and repeated funding patterns; a person reviews anything suspicious before money is affected.
`;

/**
 * Sections sent with every question, and the rest by topic. The whole knowledge is about 5,000
 * tokens and Groq's free tier allows 8,000 a minute for the whole app, so each question carries only
 * what it's likely to need: the core (money, what Stake-Sync is, every page, fees) plus the sections
 * whose words appear in the question, the recent conversation or the page.
 */
const ALWAYS = ['Money:', 'Stake-Sync: what it is', 'Every page', 'Fees'];
const TOPICS: [string, RegExp][] = [
  ['Getting started', /\b(start|sign ?up|new here|begin|how (does|do)|what is|welcome|first)\b/i],
  ['Stakes, sponsor pools and settlement', /stake|sponsor|pool|settle|payout|paid out|win|won|reward|forfeit|split|prize/i],
  ['Joining a challenge', /\b(join|enter|accept)|rules hash|full\b/i],
  ['Strikes, penalties and freezes', /strike|penalt|miss|freez|frozen|skip|leav|late|grace/i],
  ['How verification works', /verif|proof|check|photo|github|leetcode|duolingo|chess|wakatime|step|strava|fitness|read|quiz|book|count|track|codeforces|youtube|steam|todoist|twitch|commit|provider|down|outage/i],
  ['Connecting accounts', /connect|link|github|leetcode|duolingo|chess|wakatime|codeforces|youtube|steam|todoist|twitch|google|provider|authori[sz]e/i],
  ['Creating a challenge', /creat|host|publish|make a challenge|set up a challenge|new challenge|1-on-1|duel|private|invite/i],
  ['Goal Pacts', /\bpacts?\b|\bgoals?\b|check-?ins?\b|accountab|partner|nudge|cheer/i],
  ['Disputes', /disput|appeal|wrong|unfair|mistake|contest|moderat/i],
  ['Reputation', /reputation|score|badge|achievement|rank|leaderboard|profile/i],
  ['Organizations', /\borg|organi[sz]ation|team|company|club|school|announcement|members-only/i],
  ['Notifications', /notif|remind|email|push|bell|calendar|mute|alert/i],
  ['Account levels and fair play', /level|identity|kyc|phone|fair|farm|multi|ban|flag|restrict|suspend/i],
];
/** Pages that imply a topic even when the question doesn't name it. */
const PAGE_TOPICS: [RegExp, string[]][] = [
  [/^\/create/, ['Creating a challenge']],
  [/^\/c\//, ['Joining a challenge', 'Strikes, penalties and freezes', 'Stakes, sponsor pools and settlement']],
  [/^\/(connect|settings)/, ['Connecting accounts', 'Notifications']],
  [/^\/(orgs?|o)\//, ['Organizations']],
  [/^\/read\//, ['How verification works']],
  [/^\/pacts?\//, ['Goal Pacts']],
  [/^\/dashboard/, ['Strikes, penalties and freezes', 'Stakes, sponsor pools and settlement']],
];
/** When nothing matches, the questions people ask most. */
const FALLBACK = ['Getting started', 'Joining a challenge', 'Strikes, penalties and freezes'];

export function knowledgeFor(f: KnowledgeFacts, text: string, page?: string) {
  const sections = knowledge(f)
    .split(/\n(?=# )/)
    .map((s) => s.trim())
    .filter(Boolean);
  const title = (s: string) => s.slice(2, s.indexOf('\n') === -1 ? undefined : s.indexOf('\n'));
  const wanted = new Set<string>();
  for (const [name, re] of TOPICS) if (re.test(text)) wanted.add(name);
  for (const [re, names] of PAGE_TOPICS) if (page && re.test(page)) names.forEach((n) => wanted.add(n));
  if (!wanted.size) FALLBACK.forEach((n) => wanted.add(n));
  const keep = (s: string) => ALWAYS.some((a) => title(s).startsWith(a)) || [...wanted].some((w) => title(s).startsWith(w));
  const kept = sections.filter(keep);
  const left = sections.filter((s) => !keep(s)).map(title);
  return `${kept.join('\n\n')}${left.length ? `\n\n(Also covered, not loaded for this question: ${left.join('; ')}. If they ask about one of these and you lack the details, say so briefly and suggest asking again with more detail or emailing stakesync2@gmail.com.)` : ''}`;
}
