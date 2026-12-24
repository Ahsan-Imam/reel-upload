// Runs on GitHub Actions in the public reel-upload repo, every 5 minutes, so reels go out on time with the Mac off.
// Instagram has no scheduling of its own. The Mac (production/scripts/post-instagram.mjs) drops each allowed reel here as
// queue/<id>.json plus a release <id> holding the video; this posts it when its time comes and writes back what happened.
// Statuses: queued -> posting -> publishing -> posted | failed | unsure. Never repeats one that reached "publishing".
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";

const { META_ACCESS_TOKEN: token, INSTAGRAM_BUSINESS_ACCOUNT_ID: ig, GITHUB_REPOSITORY: repo } = process.env;
const MINUTE = 60_000, TRIES = 12;
const hide = (text) => String(text).replaceAll(token, "***"); // this repo is public
const run = (cmd, ...args) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
async function graph(where, body) {
	const r = await fetch(`https://graph.facebook.com/v27.0/${where}`, { method: body ? "POST" : "GET", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
	const j = await r.json();
	if (!r.ok || j.error) throw new Error(hide(`Instagram: ${j.error?.message || r.status}`));
	return j;
}
async function save(file, reel) {
	writeFileSync(file, JSON.stringify({ ...reel, at: new Date().toISOString() }, null, 2) + "\n");
	run("git", "add", file);
	run("git", "commit", "-m", `${reel.id}: ${reel.status}`);
	for (let n = 1; ; n++) try {
		run("git", "pull", "--rebase", "-q");
		run("git", "push", "-q");
		return;
	} catch (e) {
		if (n >= 6) throw e; // GitHub sometimes refuses a push right after the last one
		await new Promise((r) => setTimeout(r, 3000 * n));
	}
}

// queue/: reels from the Mac. memes/: the meme channel (production/memes/memes.mjs), posted to its own account unless
// disallowed on Telegram (reel-trigger api/telegram.js) before postAt.
const files = ["queue", "memes"].flatMap((dir) => existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((f) => `${dir}/${f}`) : []);
for (const file of files) {
	if (!existsSync(file)) continue; // taken back by the Mac since the last pull
	let reel = JSON.parse(readFileSync(file, "utf8"));
	if (reel.status === "posting" && Date.now() - new Date(reel.at) > 30 * MINUTE) reel = { ...reel, status: "queued" }; // a run that died before Instagram heard of it
	if (reel.status !== "queued" || new Date(reel.postAt) > Date.now() || new Date(reel.retryAt) > Date.now()) continue;
	let publishing = false;
	try {
		const account = reel.account === "memes" ? process.env.MEME_INSTAGRAM_ACCOUNT_ID : ig; // never falls back to the reels account
		if (!account) throw new Error("No MEME_INSTAGRAM_ACCOUNT_ID secret: not posted.");
		await save(file, { ...reel, status: "posting", error: undefined });
		const assets = reel.files || [reel.file || `${reel.id}.mp4`]; // a .jpg is posted as a photo, several files as a carousel
		const links = [];
		for (const asset of assets) {
			const link = await fetch(`https://github.com/${repo}/releases/download/${reel.id}/${asset}`, { method: "HEAD", signal: AbortSignal.timeout(60_000) });
			if (!link.ok) throw new Error(`The link to ${asset} does not open (${link.status}).`);
			links.push(link.url);
		}
		// The reel's cover, on the first try only: a cover that fails must never hold the reel back.
		const cover = reel.cover && !reel.tries && await fetch(`https://github.com/${repo}/releases/download/${reel.id}/${reel.cover}`, { method: "HEAD", signal: AbortSignal.timeout(60_000) }).catch(() => null);
		let box;
		if (assets.length > 1) {
			const children = [];
			for (const url of links) children.push((await graph(`${account}/media`, { image_url: url, is_carousel_item: true })).id);
			box = (await graph(`${account}/media`, { media_type: "CAROUSEL", children, caption: reel.caption })).id;
		} else box = (await graph(`${account}/media`, assets[0].endsWith(".jpg") ? { image_url: links[0], caption: reel.caption } : { media_type: "REELS", video_url: links[0], cover_url: cover?.ok ? cover.url : undefined, caption: reel.caption })).id;
		for (let n = 0; ; n++) {
			const { status_code: state } = await graph(`${box}?fields=status_code`);
			if (state === "FINISHED") break;
			if (state === "ERROR" || state === "EXPIRED" || n >= 240) throw new Error(`Instagram could not process the video (${state}).`);
			await new Promise((r) => setTimeout(r, 5000));
		}
		publishing = true;
		await save(file, { ...reel, status: "publishing" });
		const { id: mediaId } = await graph(`${account}/media_publish`, { creation_id: box });
		const done = { ...reel, status: "posted", mediaId, postedAt: new Date().toISOString(), error: undefined };
		await save(file, done); // up: say so before anything else can fail
		const { permalink } = await graph(`${mediaId}?fields=permalink`).catch(() => ({}));
		if (permalink) done.permalink = permalink;
		if (reel.firstComment) await graph(`${mediaId}/comments`, { message: reel.firstComment }).then(() => (done.commented = true), (e) => (done.commentError = e.message));
		await save(file, done);
		console.log(`${reel.id}: posted ${permalink || mediaId}`);
	} catch (e) {
		const tries = (reel.tries || 0) + 1;
		const error = hide(e.message);
		await save(file, publishing ? { ...reel, status: "unsure", error } : { ...reel, status: tries >= TRIES ? "failed" : "queued", tries, retryAt: new Date(Date.now() + tries * 10 * MINUTE).toISOString(), error });
		console.log(`${reel.id}: ${publishing ? "unsure" : "not posted"} - ${error}`);
	}
	try {
		if (["posted", "failed"].includes(JSON.parse(readFileSync(file, "utf8")).status)) for (let n = 1; ; n++) try {
			run("gh", "release", "delete", reel.id, "-R", repo, "--yes", "--cleanup-tag"); // no video stays public longer than needed
			break;
		} catch (e) {
			if (n >= 4) throw e; // GitHub sometimes answers 500 here
			await new Promise((r) => setTimeout(r, 5000 * n));
		}
	} catch (e) {
		console.log(`${reel.id}: the video is still in the releases - ${e.message}`);
	}
}
