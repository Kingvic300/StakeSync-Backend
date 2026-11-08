/**
 * Everything the help assistant knows about Stake-Sync. It's sent to the model with every
 * question, so keep it accurate: when a feature, fee or screen changes, change it here too.
 * Fees and limits are filled in from live settings (see AssistantService).
 */
export interface KnowledgeFacts {
  joinPct: number;
  forfeitPct: number;
  orgSponsorPct: number;
  maxStakeUsd: number;
  maxSponsorUsd: number;
  maxDurationDays: number;
  welcomeCredits: number;
  /** False until mainnet: buying credits, USDC deposits and USDC stakes are "coming soon". */
  realMoney: boolean;
  /** Currency of card top-ups (e.g. "NGN"), or null when buying credits isn't set up. */
  cardTopUp: string | null;
  appUrl: string;
}

const comingSoon = (f: KnowledgeFacts) =>
  f.realMoney
    ? ''
    : `
# Right now: credits only (important, overrides anything below)
- Every challenge is staked in credits for now. Each account gets ${f.welcomeCredits} free welcome credits at sign-up.
- ${f.cardTopUp ? 'Buy more credits by card: Wallet → Buy credits, choose an amount, and pay on Paystack\'s secure page (card, bank transfer or USSD, in ' + f.cardTopUp + '). Credits land as soon as the payment is confirmed, usually within seconds. Paying from a crypto wallet is coming soon.' : 'Buying more credits (by card, or from a crypto wallet) is coming soon.'} Adding USDC, real-money stakes and sponsor pools are coming soon.
- A wallet is only needed to buy credits once that opens. Joining a credit challenge never reads or charges your wallet.
- Asking for more credits: Wallet → Ask for credits. Pick $25, $50 or $100 and say in a sentence what they're for. A person (an admin) approves or declines it, usually within a day, and you get a notification; they may grant less than asked. One request can be open at a time, up to 3 requests in 30 days, and you need a confirmed email.
- Leaving a challenge: open the challenge → Leave challenge. Your whole stake is forfeited (it goes to the challenge's forfeit pool) and the joining fee isn't returned, however your days went so far. Checks stop at once, you stay listed as not finished, and you can't rejoin. It can't be undone. Leaving USDC challenges isn't available yet; no-stake challenges can be left any time with nothing lost.
- Credits come in two kinds that never mix: welcome credits (free, play money) and bought credits. Each credit challenge takes one kind only, chosen by the host. Buy credits from Wallet → Buy credits: by bank transfer to your own account number (naira), by card, or with USDC on the Stellar network (send to the Stake-Sync address with your own memo number from Buy credits → Stellar; always include the memo; 1 USDC = 1 credit). Bought credits, and anything you win with them, can be withdrawn from Wallet → Withdraw to a Nigerian bank account in your name (naira) or to a Stellar USDC address (add the memo if your exchange gives one). New payout details wait 24 hours first. A withdrawal is a request: the Stake-Sync team checks and sends it within 2–3 working days, and you can cancel until it's approved. Each way of paying shows as soon as it's switched on. Welcome credits and what you win with them stay credits. Credits can't be sent to other people.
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
- /add-money : step-by-step guide to buying USDC and adding it, withdrawing, FAQ.
- /organizations : Stake-Sync for universities, companies, communities and brands.
- /orgs/<slug> : an organization's public page.
- /i/<code> : a challenge invite link. /join : type an invite code. /join/<code> : an organization invite.
- /terms : Terms of Service. /privacy : Privacy Policy.
Account:
- /signup : create an account. /login : sign in. /forgot : reset a forgotten password (email link, then /reset-password). /verify-email : confirm your email.
- /start : onboarding after sign-up (wallet setup, connecting accounts).
Signed in:
- /overview (Home): today's challenges, what needs doing, balance.
- /dashboard (My challenges): everything you joined or host, active and past.
- /explore: browse open challenges by category, stake, reward, verification method. Filter and sort (trending, starting soon, reward, new, participants).
- /create: create a challenge.
- /c/<challenge> : a challenge page: rules, verification matrix, join button, chat, leaderboard, your days, proof upload, disputes.
- /leaderboard: people and organization leaderboards. People are ranked live, every day, by how many days they verified in the last 30 (then consistency, streak and commitment score), so you climb as you show up, not only when a challenge ends. "All time" ranks by challenges finished.
- /wallet: balance, Add money, Withdraw, history, linked wallets.
- /u/<handle>: a profile (achievements, active, history). Your own profile has a Settings tab (/u/<you>?tab=settings, or just /profile) for privacy, notifications and calendar reminders. "Edit profile" changes name, bio, photo and profile theme.
- /disputes: your disputes.
- /workout/<challenge>: camera rep counter for push-up / sit-up / squat challenges.
- /join or /i/<code>: enter or open an invite code. /orgs/<slug>: an organization's public page. /org/<slug>/…: an organization's workspace (challenges, members, announcements, sponsorship, settings).
- Public pages: /how-it-works, /verification (what each integration checks), /add-money (step-by-step guide), /organizations, /terms, /privacy.

# Getting started
1. Sign up with email (confirm it from the email we send) or Google.
2. Onboarding asks whether you've used a crypto wallet before. New to crypto: we set up a balance (an embedded wallet) for you behind the scenes. Already have one: connect Phantom, Solflare or Backpack.
3. Onboarding also offers to connect the accounts you use (GitHub, LeetCode, Duolingo…). It's optional: you can skip and connect later, only when a challenge needs it.
4. Every new account gets ${f.welcomeCredits} welcome credits: play money for credit challenges only. They can't be withdrawn, they only work in welcome-credit challenges, and winnings there stay welcome credits. Credit challenges need no wallet signature and use the same fees as money challenges, paid in credits (see Fees).
${comingSoon(f)}

# Money: USDC on Solana only
- Your balance is held in USDC (a digital US dollar issued by Circle) on the Solana network, in a wallet only you control. Stake-Sync can't spend it.
- There are no card, bank or naira on-ramps inside Stake-Sync. Money comes in and out as USDC.
- Add money (Wallet → Add money): copy your address under "Send USDC". Buy USDC on an exchange such as Binance, Bybit, KuCoin, OKX or Coinbase (card, bank transfer or P2P in local currency). In the exchange choose Withdraw/Send, pick USDC, paste your address and pick the Solana network (may say SOL or SPL). Compare the first and last four characters of the address. First time, send a small test amount. It usually arrives within a minute. Full guide: /add-money.
- Two safety rules: send only USDC (other coins can be lost) and always choose the Solana network (other networks can lose the money). If sent on the wrong network, contact the exchange first; Stake-Sync can't reach money sent on another network.
- From another Solana wallet: any Solana wallet holding USDC works, or in Wallet tap Add money → Connect a wallet and use it directly. Holding SOL? Connect the wallet and tap "Convert SOL to USDC" (keep a little SOL for the swap fee).
- Withdraw (Wallet → Withdraw): copy your exchange's USDC deposit address on the Solana network, paste it, enter the amount, approve. Then sell the USDC on the exchange for local currency and withdraw to your bank, or keep dollars.
- Network fees: Stake-Sync pays Solana network fees for joining, sponsoring, claiming and withdrawing. You only need SOL to send or convert from your own wallet outside Stake-Sync.
- Stake-Sync charges nothing to add or withdraw USDC; your exchange may charge its own fees.
- USDC protects your stake from local-currency inflation during a challenge, but its value in your own currency still moves with the exchange rate, and it isn't a bank deposit.
- Testing on devnet: free test USDC from Circle's faucet (faucet.circle.com), choose USDC and Solana Devnet. Test USDC only works on devnet; real USDC only on mainnet.

# Fees
- ${f.joinPct}% joining fee on top of your stake when you join (refunded if the challenge is cancelled).
- Of stakes and penalties people forfeit, Stake-Sync keeps ${f.forfeitPct}% and the finishers split the other ${100 - f.forfeitPct}%.
- Organizations sponsoring a reward pool pay a ${f.orgSponsorPct}% fee on top (refunded if cancelled).
- Your own stake coming back and sponsor prizes are never charged.
- Credit challenges work the same way, in credits: a ${f.joinPct}% joining fee on top of the stake (a 20-credit stake costs 20.40; refunded if cancelled), and of the credits people forfeit Stake-Sync keeps ${f.forfeitPct}% and finishers split ${100 - f.forfeitPct}%. So the more consistent you are, the more you take home.
- Stakes are capped at $${f.maxStakeUsd} per person for now; sponsor pools at $${f.maxSponsorUsd.toLocaleString('en')}. Challenges run up to ${f.maxDurationDays} days.

# Escrow and safety of stakes
- When you join, your stake moves from your balance into that challenge's escrow, a program on the Solana blockchain. It only pays out by the rules locked in when the challenge was created. Admins have no withdrawal access and the rules can't change.
- After the challenge ends and the dispute window closes, it settles: finishers get their stake back plus rewards; winnings and refunds land in your balance.
- Rules can't change materially after people commit. A host can only edit the rules before anyone joins.

# Joining a challenge
Open it from Explore, an invite link or code. Read the rules (requirement, verification, strikes, penalties, distribution, dispute rules, fees), tick "I've read and accept these rules", connect any account the challenge checks, choose your stake (fixed, or any amount in the creator's range, or free) and confirm. With an embedded balance it just works; with an external wallet you approve the transaction in your wallet. Joining closes when the challenge starts.
Stake types: no stake (free, great for teams and first-timers), fixed (everyone puts the same, e.g. $20), range (pick an amount inside the creator's range).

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
- Solana wallet: link an external wallet from Wallet.
If a connected account stops working (e.g. you revoked access), you'll get a "Reconnect" notification; reconnecting re-checks past days.

# Creating a challenge (/create)
Choose: title and description, category (Coding, Web3, Fitness, Learning, Building, Writing, Content Creation, Productivity, Gaming, Languages, Social, Lifestyle), group or 1-on-1 (duel: private, two people), one or two verification methods (with two, every day needs both), the settings for each method, days mode (required days of total) or count mode (a total target), length (up to ${f.maxDurationDays} days), start date (at least a few hours ahead; reading challenges at least a day ahead), stake (none, fixed, or range; USDC or welcome credits), the strike structure, freezes, dispute window, privacy (public, private invite-only, or members-only for organizations) and participant limit. Optional extra rules (photo-checked or self-reported). You agree to the rules and terms, and money challenges are set up on Solana in the background ("setting up" status). You need a confirmed email to create challenges.
Share a challenge with its invite link or code. Hosts review photo proofs and can report suspicious automatic results to the risk team.

# Disputes
If a day is marked wrongly, open a dispute within the window (usually 48 hours after the result) from the challenge page: choose the result, explain and add links/evidence. A moderator checks the verification data, then approves the day, confirms the miss, or asks for more. The affected money stays on hold until decided. Most disputes are decided within 2 days.

# Reputation
Every finished challenge adds a verified achievement to your profile. Your commitment score weighs difficulty, consistency and verification strength; stake size never affects it. Privacy settings let you hide your profile, active challenges, amounts or name on leaderboards.

# Organizations
Universities, companies, communities and brands get an organization account with admins, a dashboard, members-only or private challenges, reward pools held in escrow, invites, announcements, moderation and result exports. Sponsorship is paid in USDC on Solana (plus a ${f.orgSponsorPct}% fee). New organizations must be verified by Stake-Sync before creating challenges (usually within two working days). Contact stakesync2@gmail.com for brand campaigns.

# Notifications
In-app inbox (bell), push notifications, optional email, and calendar reminders. Mute categories in Settings.

# Account levels and fair play
Free and low-value challenges need email and one connected account; higher stakes need phone, wallet and an established provider account; high-value sponsored competitions may need identity checks. Stake-Sync looks for multi-account farming, identical proofs and repeated funding patterns; a person reviews anything suspicious before money is affected.
`;
