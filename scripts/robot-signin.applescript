-- Robot sign-in. Double-click app on Kevin's Desktop, built with scripts/build-robot-signin.sh
-- (osacompile + a URL scheme in Info.plist so a link can open it: robotsignin://site/<host>
-- and robotsignin://all).
--
-- WHY (4 Sep 2026): agents work in a browser profile Kevin signs into by hand, so no agent
-- ever holds a password or a security code. Sessions lapse (GOV.UK One Login after an hour),
-- and a robot that meets a signed-out site leaves ONE line on the task, "SIGN-IN NEEDED:
-- <site>", and stops. This app is Kevin's whole part: one click, a plain Chrome window on the
-- robot profile (mock keychain, no automation attached, exactly as `agent-browser.js login`
-- does), sign in, Cmd+Q, and the next site opens.
--
-- HOW THE CHAIN RUNS (rewritten 8 Sep 2026, after the first morning it was used for real):
--   1. Every waiting site opens in turn: window, sign in, Cmd+Q, next window. Nothing else
--      runs in between. The robot profile can only be open in ONE place, and the old flow
--      started a headless robot run after each window; that run and the next window then
--      fought over the profile, and the run's shell also kept the app's pipe open, so the
--      app sat waiting on a fifteen-minute job. Kevin signed in once and nothing happened.
--   2. The moment each window closes, `agent-dispatch.py signin-done` hands that site's
--      waiting tasks back to their robots (Airtable only, a few seconds). Even if nothing
--      else below runs, the 30-minute hand-back poller works them from there: `queue`
--      counts them as signinReopened hand-backs (15 Sep 2026).
--   3. After the LAST window, ONE pickup run starts through the job queue, fully detached
--      (scripts/detach.py), and works every handed-back task while the sessions are live.
--   Every failure is a notification, never silence: a site that could not open is skipped
--   and named at the end, and the chain carries on.
--
-- ONLY A SITE THAT IS REALLY SIGNED OUT GETS A WINDOW (15 Sep 2026). `signin-waiting`
-- walks each site's door first (agent-browser.js session, or its ledger verdict when under
-- 30 minutes old). A site the robot is already signed into is handed back on the spot and
-- reported under alreadyLive; this app names it in a notification and never opens it. Kevin
-- had been opening Facebook and Pingen windows for sessions that were live all along.
-- AppKit for one thing only: hiding the progress window (hideProgress). Scripting additions
-- must then be named, or display dialog and do shell script stop working.
use AppleScript version "2.4"
use framework "Foundation"
use framework "AppKit"
use scripting additions

property repo : "/Users/kevinbrittain/Projects/leadership-dashboard"
property waitingFile : "/Users/kevinbrittain/knowledge-os/logs/signin-pickup/waiting.json"
-- The robots live on ONE Mac: the one holding the job queue's state folder. This app sits on the
-- iCloud Desktop, so the same copy appears on Kevin's other Mac, where ~/knowledge-os is a
-- read-only placeholder file (1 Oct 2026: he pressed Your turn on the MacBook Air; that copy
-- looked for the robot's plan on the Air's disk and said "The robot has no plan ready"). Worse,
-- a double-click there would have run the robots' sign-in check from the wrong Mac. Every
-- entry point asks onRobotsMac() first and does nothing else when the answer is no.
property estateMarker : "/Users/kevinbrittain/knowledge-os/logs/queue"
-- Two ways to the mini's screen (19 Oct 2026). The name only works at home: a .local name is
-- answered by Bonjour on the home network alone, and the router (192.168.1.1, the only DNS
-- server) does not know it, so over Teleport it never resolves. The fixed address is the
-- mini's Wi-Fi booking in UniFi and answers at home and over Teleport alike.
property robotsMacAddress : "192.168.1.205"
property robotsMacName : "Mac-mini.local"
property screenSharingPort : 5900

on onRobotsMac()
	return (do shell script "test -d " & quoted form of estateMarker & " && echo yes || echo no") is "yes"
end onRobotsMac

-- The fixed address when its Screen Sharing port answers within 2 seconds, else the name, which
-- still finds the mini at home if the fixed address ever moves.
on robotsMacScreen()
	set answers to do shell script "/usr/bin/nc -z -G 2 " & quoted form of robotsMacAddress & " " & screenSharingPort & " >/dev/null 2>&1 && echo yes || echo no"
	if answers is "yes" then return "vnc://" & robotsMacAddress
	return "vnc://" & robotsMacName
end robotsMacScreen

-- The shell's `open`, never `open location`: this script has its own open location handler,
-- which would catch the command and show the not-on-the-mini box again.
on robotsMacScreenCommand()
	return "open " & quoted form of robotsMacScreen()
end robotsMacScreenCommand

-- Said on any other Mac: where the robots are, and one button to their screen. Nothing else runs.
on notOnRobotsMac()
	try
		activate
		display dialog "The robots live on the Mac mini, and this is a different Mac." & return & return & "Robot sign-ins and Your turn open the robot's own browser window on the mini's screen, so press the button there. At home, the button below opens the mini's screen from here. Away from home, connect Teleport first." with title "Robot sign-in" buttons {"Close", "Open the Mac mini's screen"} default button "Open the Mac mini's screen" cancel button "Close"
	on error number -128
		return
	end try
	try
		do shell script robotsMacScreenCommand()
	on error errMsg
		display alert "Robot sign-in" message "The mini's screen could not be opened from here: " & errMsg & return & return & "Open Screen Sharing yourself and connect to " & robotsMacAddress & "."
	end try
end notOnRobotsMac

on nodeBin()
	return do shell script "ls -d /Users/kevinbrittain/.nvm/versions/node/*/bin/node | sort -V | tail -1"
end nodeBin

on sh(cmd)
	return do shell script "cd " & quoted form of repo & " && " & cmd
end sh

-- A step that takes longer than a moment: the session check, the sign-in window, the hand-back.
-- `do shell script` holds the app's only thread until its command ends, so a session check of
-- up to two minutes left a frozen app, a spinning wheel and "Not Responding" (28 Sep 2026: Kevin
-- pressed Sign in, saw that for 40 seconds and force-quit it, which ended the chain; the Mac's
-- hang report showed the app waiting on signin-waiting's hidden Chrome). The command now runs
-- detached and the app waits in short delays, which keep it answering, behind a progress window
-- that says what is happening. Stop in that window ends the chain (error -128); the step already
-- running finishes on its own. Returns stdout and fails with stderr, as sh() does, so callers
-- read the answer exactly as before. doing "" shows no progress window (the sign-in window step,
-- where the Chrome window is what Kevin needs to see).
on shWait(cmd, doing)
	-- $TMPDIR, never the shared temp directory (finding 20260828-agent-slot-run-391): out and err
	-- here hold whatever a sign-in step prints, and /tmp is world-listable on this Mac.
	set tmp to do shell script "mktemp -d \"${TMPDIR:-$HOME/Library/Caches}/robot-signin.XXXXXX\""
	set rcFile to tmp & "/rc"
	-- A subshell, so an `exit` in the step ends the step and never the wrapper. The exit code lands
	-- last, by rename, so a present rc file means stdout and stderr are complete.
	set job to "cd " & quoted form of repo & " && ( " & cmd & " ) > " & quoted form of (tmp & "/out") & " 2> " & quoted form of (tmp & "/err") & "; echo $? > " & quoted form of (rcFile & ".part") & " && mv " & quoted form of (rcFile & ".part") & " " & quoted form of rcFile
	set jobPid to do shell script "/usr/bin/python3 " & quoted form of (repo & "/scripts/detach.py") & " -- /bin/bash -c " & quoted form of job
	-- "dead": the step ended without writing its exit code (killed), so never wait on it for ever.
	set poll to "test -e " & quoted form of rcFile & " && echo done || { kill -0 " & jobPid & " 2>/dev/null && echo running || { test -e " & quoted form of rcFile & " && echo done || echo dead; }; }"
	if doing is not "" then
		set progress total steps to -1
		set progress completed steps to 0
		set progress description to doing
	end if
	try
		repeat
			set state to do shell script poll
			if state is not "running" then exit repeat
			delay 0.25
		end repeat
	on error errMsg number errNum
		if doing is not "" then clearProgress()
		do shell script "rm -rf " & quoted form of tmp
		error errMsg number errNum
	end try
	if doing is not "" then clearProgress()
	if state is "dead" then
		do shell script "rm -rf " & quoted form of tmp
		error "the step ended without a result (it was stopped from outside)" number 1
	end if
	set rc to (do shell script "cat " & quoted form of rcFile) as integer
	set out to do shell script "cat " & quoted form of (tmp & "/out")
	set errText to do shell script "cat " & quoted form of (tmp & "/err")
	do shell script "rm -rf " & quoted form of tmp
	if rc is not 0 then
		if errText is "" then set errText to "the step stopped with exit code " & rc
		error errText number rc
	end if
	return out
end shWait

-- A finished step leaves a full, still bar and no text: a sliding bar with nothing under way
-- read as "still working" while the next dialog waited on Kevin.
on clearProgress()
	set progress total steps to 1
	set progress completed steps to 1
	set progress description to ""
	set progress additional description to ""
end clearProgress

-- Hide the progress window when the screen passes to Kevin (29 Sep 2026: "windows jump around"
-- and "the progress box stays"). Once hidden it stays hidden for the rest of the run, whatever
-- progress is set after; the site list, the Chrome window, the notifications and the closing box
-- speak from there. Only a VISIBLE window is ordered out: ordering out the applet's hidden helper
-- window as well stopped the next dialog from ever appearing (found in testing). With nothing on
-- screen another app can take the front, and a dialog from a background applet then waits unseen
-- (AEInteractWithUser) until Kevin clicks the Dock icon: 2 of 3 test runs stalled that way. So
-- the app comes forward, which keeps its hidden windows hidden. Only in the applet: osascript (the
-- tests) has no windows and must never take the front. Cosmetic, so a failure is ignored.
on hideProgress()
	try
		set ws to current application's NSApplication's sharedApplication()'s |windows|()
		set n to (ws's |count|()) as integer
		repeat with i from 0 to (n - 1)
			set w to (ws's objectAtIndex:i)
			if (w's isVisible()) as boolean then w's orderOut:(missing value)
		end repeat
		if n > 0 then activate
	end try
end hideProgress

-- Every sign-in this app can open, as "label | host | url | profile" lines. One line per robot
-- profile, not per site (25 Sep 2026): each Duckworth flat is its own Utilita login in its own
-- profile, and while this list held only the main profile the watcher's "open the Robot sign-in
-- app" line sent Kevin somewhere that could not sign either flat back in.
on allSites()
	set got to splitSiteList(sh(quoted form of nodeBin() & " scripts/agent-browser.js signin-list 2>&1"))
	if (count of (skipped of got)) > 0 then
		set AppleScript's text item delimiters to "; "
		display notification ((skipped of got) as text) with title "Robot sign-in: a sign-in could not be listed"
		set AppleScript's text item delimiters to ""
	end if
	return sites of got
end allSites

-- signin-list names an unusable profile entry on a "SKIPPED: " line. `do shell script` drops
-- stderr on success, so those lines come through stdout and are said out loud here, never
-- offered as a site (found in review, 25 Sep 2026: a flat could vanish from the list in silence).
on splitSiteList(raw)
	set theSites to {}
	set theSkipped to {}
	repeat with L in paragraphs of raw
		set L to L as text
		if L starts with "SKIPPED: " then
			set end of theSkipped to text 10 thru -1 of L
		else if L is not "" then
			set end of theSites to L
		end if
	end repeat
	return {sites:theSites, skipped:theSkipped}
end splitSiteList

-- The first line of the full list: give the robot a site it has never had.
property addNewItem : "+ Add a new site…"
-- Replace a key (Kevin, 16 Oct 2026): "If you log them all in a central place that's not publicly
-- available and police that, then you can manage that side of things for me." His whole part is
-- one paste. scripts/key-register.py tests the new value BEFORE anything changes, writes it to the
-- robots' key file and pushes it to every Worker and GitHub copy. The value goes from a hidden box
-- into a 0600 file in a 0700 folder, never onto a command line (any process can read those), and
-- the script deletes that file the moment it reads it. robotsignin://key opens the list;
-- robotsignin://key/<name> goes straight to one key.
property replaceKeyItem : "+ Replace a key (paste a new one)…"

on fieldCount(theLine)
	set AppleScript's text item delimiters to " | "
	set n to count of text items of theLine
	set AppleScript's text item delimiters to ""
	return n
end fieldCount

-- The robot profile a line signs into. Lines from waitingSites() carry three fields: a task
-- waiting on a site always means the main profile.
on profileOf(theLine)
	if fieldCount(theLine) < 4 then return "default"
	return fieldOf(theLine, 4)
end profileOf

-- A line for runChain from what Kevin typed. " | " separates the fields, so a bar in the name
-- would shift the url into the host's place.
on newSiteLine(theName, theHost, theUrl)
	set AppleScript's text item delimiters to {return, linefeed}
	set bits to text items of theName
	set AppleScript's text item delimiters to " "
	set theName to bits as text
	set AppleScript's text item delimiters to "|"
	set bits to text items of theName
	set AppleScript's text item delimiters to "-"
	set theName to bits as text
	set AppleScript's text item delimiters to ""
	if theName is "" then set theName to theHost
	-- The fifth field marks a site Kevin added on purpose: `login --add` may then record a
	-- sibling of a listed site (www.youtube.com beside studio.youtube.com) as its own site.
	return theName & " | " & theHost & " | " & theUrl & " | default | new"
end newSiteLine

-- "Add a new site…" (25 Sep 2026): Kevin pastes the site's sign-in page and names it, and the
-- window opens as for any other site. `login` puts the site on the allowlist WITH that page, so
-- it is on this list for every sign-in after, and the daily keep-alive visits it. Returns the
-- lines for runChain: {} when he cancels or the address is not an https one, and the site's own
-- lines when it is already on the list, so a site with its own profiles (a Utilita flat) opens
-- on those and never on the main one (found in review).
--
-- From a blocked robot's "+ Add this site" (8 Oct 2026), WALLHOST is the address the robot is
-- blocked on, and the box starts there. Before, the box started blank: Kevin typed tiktok.com three
-- times for a robot blocked on www.tiktok.com, and four times signed in to AXA's quote site for one
-- blocked on axa.co.uk, and the wall asked again each time. Whatever he settles on, the wall's
-- address rides on the sign-in (`login --for-wall`), so the robot learns which site he meant.
on askNewSite(wallHost)
	-- Same reason as runReplaceKey: this is reached from the AI Agents page's + Add this site
	-- link, and its box must not wait behind another window.
	activate
	if wallHost is "" then
		set promptText to "Paste the address of the site's sign-in page. The robots will be able to use this site once you have signed in."
		set startUrl to "https://"
	else
		set promptText to "A robot is blocked until " & wallHost & " is on its list. Press Next to add it and sign in. If you know the sign-in page is somewhere else, paste that instead."
		set startUrl to "https://" & wallHost & "/"
	end if
	try
		set theUrl to text returned of (display dialog promptText default answer startUrl with title "Robot sign-in: add a site" buttons {"Cancel", "Next"} default button "Next" cancel button "Cancel")
	on error number -128
		return {}
	end try
	-- Node parses it, so a pasted address with stray spaces comes back clean: host, then href.
	try
		set parsed to paragraphs of sh(quoted form of nodeBin() & " -e " & quoted form of "const u=new URL(process.argv[1]);if(u.protocol!=='https:'||!u.hostname.includes('.')||u.username||u.password)process.exit(1);console.log(u.hostname.toLowerCase()+'\\n'+u.href)" & " " & quoted form of theUrl)
		set theHost to item 1 of parsed
		set theUrl to item 2 of parsed
	on error
		display alert "That is not a sign-in page address" message "It needs to start with https:// and name a website, with no name or password in it. Nothing was added."
		return {}
	end try
	-- The site this address belongs to, resolved as the task side resolves a sign-in line: its
	-- own entry, a parent (www.tax.service.gov.uk is HMRC) or a sibling (www.utilita.co.uk is
	-- the two flats). Only an address nothing owns is a new site.
	set known to sites of splitSiteList(sh(quoted form of nodeBin() & " scripts/agent-browser.js signin-list --for " & quoted form of theUrl & " 2>&1"))
	if (count of known) > 0 then
		display notification theHost & " is already on the list as " & fieldOf(item 1 of known, 1) & ". Opening it." with title "Robot sign-in"
		return forWall(known, wallHost)
	end if
	try
		set theName to text returned of (display dialog "What should the robots call this site?" default answer theHost with title "Robot sign-in: add a site" buttons {"Cancel", "Open sign-in"} default button "Open sign-in" cancel button "Cancel")
	on error number -128
		return {}
	end try
	return forWall({newSiteLine(theName, theHost, theUrl)}, wallHost)
end askNewSite

-- The address an "+ Add this site" link names (robotsignin://add/<host>), or "". Only a plain host
-- name gets through; anything else opens the ordinary blank box.
on wallAddHost(body)
	if body does not start with "add/" or (length of body) < 5 then return ""
	set theHost to text 5 thru -1 of body
	set ok to do shell script "printf %s " & quoted form of theHost & " | grep -Eq '^[a-z0-9]([a-z0-9-]*[a-z0-9])?([.][a-z0-9]([a-z0-9-]*[a-z0-9])?)+$' && echo yes || echo no"
	if ok is "yes" then return theHost
	return ""
end wallAddHost

-- Each line with the blocked address as a sixth field, for loginCommand's --for-wall. A line from
-- the list (four fields) is marked "known" in the fifth, so it never gets --add.
on forWall(theLines, wallHost)
	if wallHost is "" then return theLines
	set out to {}
	repeat with theLine in theLines
		set theLine to contents of theLine
		if fieldCount(theLine) < 5 then set theLine to theLine & " | known"
		set end of out to theLine & " | " & wallHost
	end repeat
	return out
end forWall

-- Ask the engine ONCE what is waiting and keep its answer in a file the readers below
-- share. signin-waiting checks every site's session before it answers and hands back the
-- tasks of any site the robot is already signed into, so it is run once per chain, never
-- once per question (a second run would walk the doors again and find nothing to hand back).
-- onlyHost: "" checks every waiting site; a host checks that one (the per-site link).
-- A failed check is a notification and an empty answer, never a raw error dialog.
on refreshWaiting(onlyHost)
	set siteArg to ""
	set doing to "Checking which sites really need you to sign in. This can take a minute or two for each site."
	if onlyHost is not "" then
		set siteArg to " --site " & quoted form of onlyHost
		set doing to "Checking whether the robot is already signed in to " & onlyHost & ". This can take up to two minutes."
	end if
	try
		shWait("mkdir -p " & quoted form of (do shell script "dirname " & quoted form of waitingFile) & " && /usr/bin/python3 scripts/agent-dispatch.py signin-waiting" & siteArg & " > " & quoted form of waitingFile, doing)
	on error errMsg number errNum
		if errNum is -128 then error number -128
		display notification "Could not check the sites: " & errMsg with title "Robot sign-in"
		try
			sh("echo '{\"sites\":[],\"alreadyLive\":[]}' > " & quoted form of waitingFile)
		end try
	end try
	hideProgress()
end refreshWaiting

-- An unreadable or missing answer reads as nothing waiting, never as an error dialog.
on readWaiting(js)
	set theCode to "const d=JSON.parse(require('fs').readFileSync('" & waitingFile & "','utf8'));" & js
	try
		set raw to sh(quoted form of nodeBin() & " -e " & quoted form of theCode)
	on error
		return {}
	end try
	if raw is "" then return {}
	return paragraphs of raw
end readWaiting

-- Sites with a task waiting on them AND really signed out, in the order the pickup should
-- work them (short-session sites such as GOV.UK first), same line shape. A task naming a
-- site the robot cannot sign into is reported, never opened (see unknownWaiting).
on waitingSites()
	return readWaiting("for(const g of d.sites){if(g.loginUrl&&g.host!=='unknown')console.log(g.label+' ('+g.tasks.length+' waiting) | '+g.host+' | '+g.loginUrl)}")
end waitingSites

-- Tasks whose SIGN-IN NEEDED line names a site that is not on the robot's list.
on unknownWaiting()
	return readWaiting("for(const g of d.sites){if(!(g.loginUrl&&g.host!=='unknown'))for(const t of g.tasks)console.log(t.name.slice(0,60)+' -> '+g.label.slice(0,50))}")
end unknownWaiting

-- Sites the robot was already signed into: "label | host | tasks handed back" lines.
-- signin-waiting has already handed those tasks back; no window is opened for them.
on alreadyLive()
	return readWaiting("for(const g of (d.alreadyLive||[])){const n=(g.handedBack||[]).filter(h=>!h.closed).length;console.log(g.label+' | '+g.host+' | '+n)}")
end alreadyLive

-- Say which sites needed no window, and return how many tasks they handed back.
on announceLive()
	set n to 0
	set labels to {}
	repeat with L in alreadyLive()
		set n to n + ((fieldOf(L as text, 3)) as integer)
		set end of labels to fieldOf(L as text, 1)
	end repeat
	if (count of labels) > 0 then
		set AppleScript's text item delimiters to ", "
		display notification "Already signed in to " & (labels as text) & ": " & n & " task(s) handed straight back, no window needed." with title "Robot sign-in"
		set AppleScript's text item delimiters to ""
	end if
	return n
end announceLive

-- Sites that stop the robot with a "verify you are human" check (Cloudflare, 25 Sep 2026).
-- A sign-in window would not help, so none opens. A dialog, not a notification: a hidden
-- notification left Kevin watching Chrome flicker with nothing happening.
on announceBotChecks()
	set labels to readWaiting("for(const g of (d.botCheck||[]))console.log(g.label)")
	if (count of labels) is 0 then return
	set AppleScript's text item delimiters to ", "
	set msg to (labels as text) & " stops the robot with a \"Verify you are human\" check. Signing in does not remove it, so no window opens for it. Its task stays blocked and needs another route (an API key, or you doing that one step)."
	set AppleScript's text item delimiters to ""
	try
		display dialog msg with title "Robot sign-in" buttons {"OK"} default button "OK" giving up after 30
	end try
end announceBotChecks

-- The chain's outcome, always seen: a dialog that closes itself (25 Sep 2026), after 5 seconds
-- since 29 Sep 2026 (15 left the app lingering after the sign-in), with the progress window gone.
on sayDone(msg)
	display notification msg with title "Robot sign-in"
	hideProgress()
	try
		display dialog msg with title "Robot sign-in" buttons {"OK"} default button "OK" giving up after 5
	end try
end sayDone

on liveHosts()
	set hosts to {}
	repeat with L in alreadyLive()
		set end of hosts to fieldOf(L as text, 2)
	end repeat
	return hosts
end liveHosts

on fieldOf(theLine, n)
	set AppleScript's text item delimiters to " | "
	set v to text item n of theLine
	set AppleScript's text item delimiters to ""
	return v
end fieldOf

-- The window command for one line, on that line's profile. Only a four-field line carries a
-- clean name (a waiting line's reads "Pingen (2 waiting)"), and the name is used only when the
-- site is new to the allowlist. stderr stays out of stdout: `do shell script` reports stderr as
-- the error text, and that is what signInTo's notification shows. stdout is read for NOTE lines.
on loginCommand(theLine)
	set extra to ""
	if fieldCount(theLine) > 3 then set extra to " --label " & quoted form of fieldOf(theLine, 1)
	if fieldCount(theLine) > 4 then
		if fieldOf(theLine, 5) is "new" then set extra to extra & " --add"
	end if
	if fieldCount(theLine) > 5 then
		if fieldOf(theLine, 6) is not "" then set extra to extra & " --for-wall " & quoted form of fieldOf(theLine, 6)
	end if
	return quoted form of nodeBin() & " scripts/agent-browser.js login --url " & quoted form of fieldOf(theLine, 3) & " --profile " & quoted form of profileOf(theLine) & extra
end loginCommand

-- What `login` said that Kevin must hear: its NOTE lines (a site it could not record, and why).
-- Before this the app sent login's output to /dev/null, so "gov.uk is read-only, not recorded"
-- reached nobody and the site was simply missing from the list next time (found in review).
on notesIn(theOutput)
	set theNotes to {}
	repeat with L in paragraphs of theOutput
		if (L as text) starts with "NOTE: " then set end of theNotes to text 7 thru -1 of (L as text)
	end repeat
	return theNotes
end notesIn

-- One site: open the window, wait for Cmd+Q, hand the waiting tasks back.
-- Returns the number of tasks handed back, or -1 if the window could not open.
on signInTo(theLine)
	set theHost to fieldOf(theLine, 2)
	set theUrl to fieldOf(theLine, 3)
	set theLabel to fieldOf(theLine, 1)
	set theProfile to profileOf(theLine)
	display notification "Sign in, then press Cmd+Q on the Chrome window." with title "Robot sign-in: " & theLabel
	try
		set said to shWait(loginCommand(theLine), "")
		repeat with N in notesIn(said)
			display notification (N as text) with title "Robot sign-in: " & theLabel
		end repeat
	on error errMsg number errNum
		if errNum is -128 then error number -128
		display notification "Could not open the window: " & errMsg with title "Robot sign-in: " & theLabel
		return -1
	end try
	-- A task waiting on a site means the main profile. A sign-in to any other profile (a
	-- Utilita flat) hands nothing back: its reader runs on its own clock.
	if theProfile is not "default" then
		display notification "Signed in. The robot holds this login in its own browser." with title "Robot sign-in: " & theLabel
		return 0
	end if
	-- Hand this site's waiting tasks back to their robots now (Airtable only,
	-- seconds). The pickup run itself starts once every window has closed.
	try
		set n to shWait("/usr/bin/python3 scripts/agent-dispatch.py signin-done --site " & quoted form of theHost & " | /usr/bin/python3 -c 'import json,sys; print(len(json.load(sys.stdin).get(\"handedBack\", [])))'", "Handing " & theLabel & "'s waiting tasks back to the robots…")
		set n to n as integer
		if n is 0 then
			display notification "Signed in. Nothing was waiting on this site." with title "Robot sign-in: " & theLabel
		else
			display notification "Signed in. " & n & " task(s) handed back to the robots." with title "Robot sign-in: " & theLabel
		end if
		return n
	on error errMsg number errNum
		if errNum is -128 then error number -128
		display notification "Signed in, but the hand-back failed: " & errMsg with title "Robot sign-in: " & theLabel
		return 0
	end try
end signInTo

-- Start the one pickup run, detached, through the job queue. Returns true if it started.
on startPickup()
	try
		sh("/usr/bin/python3 scripts/detach.py --cwd " & quoted form of repo & " -- /usr/bin/python3 scripts/job-queue.py run signin-pickup -- " & quoted form of (repo & "/scripts/signin-pickup-run.sh") & " > /dev/null")
		return true
	on error errMsg
		display notification "Signed in, but could not start the robot: " & errMsg with title "Robot sign-in"
		return false
	end try
end startPickup

-- theLines: the sites to open in turn. liveHanded: tasks already handed back by
-- signin-waiting for sites that needed no window; they ride the same pickup.
on runChain(theLines, liveHanded)
	set handed to liveHanded
	set failed to {}
	set notOpened to {}
	set total to count of theLines
	set i to 0
	repeat with L in theLines
		set i to i + 1
		if i > 1 and (count of notOpened) is 0 then
			if not goOn(fieldOf(L as text, 1), i, total) then set end of notOpened to fieldOf(L as text, 1)
		else if (count of notOpened) > 0 then
			set end of notOpened to fieldOf(L as text, 1)
		end if
		if (count of notOpened) is 0 then
			set n to signInTo(L as text)
			if n is -1 then
				set end of failed to fieldOf(L as text, 1)
			else
				set handed to handed + n
			end if
		end if
	end repeat
	set tail to ""
	if (count of failed) > 0 then
		set AppleScript's text item delimiters to ", "
		set tail to " Could not open: " & (failed as text) & "."
		set AppleScript's text item delimiters to ""
	end if
	if (count of notOpened) > 0 then
		set AppleScript's text item delimiters to ", "
		set tail to tail & " You stopped before: " & (notOpened as text) & ". Those stay waiting."
		set AppleScript's text item delimiters to ""
	end if
	-- The first sentence says what really happened (review, 29 Sep 2026: after "Stop here" it
	-- read "All signed in" or "Nothing was waiting" while skipped sites still waited).
	set shortOf to (count of failed) + (count of notOpened)
	if shortOf > 0 then
		set lead to "Signed in to " & (total - shortOf) & " of " & total & " site(s)."
	else if handed > 0 then
		set lead to "All signed in."
	else
		set lead to "All done. Nothing was waiting on a robot."
	end if
	if handed > 0 then
		if startPickup() then
			sayDone(lead & " Pickup queued for " & handed & " task(s); the robots start when the queue is free." & tail)
		else
			sayDone(lead & " The " & handed & " task(s) are on the board and the 30-minute poll works them (it counts a sign-in as a hand-back)." & tail)
		end if
	else
		sayDone(lead & tail)
	end if
	refreshPanel()
end runChain

-- The one place to stop a chain of several sites (29 Sep 2026). Once the check ends there is no
-- progress window, and Quit waits for the step in hand, so a chain of four could only be ended by
-- opening and closing every window (each close hands that site's tasks back). Between sites this
-- box names the next one and opens it by itself after 3 seconds; "Stop here" ends the chain and
-- the rest stay waiting. A single-site sign-in never sees it.
on goOn(theLabel, i, total)
	hideProgress()
	try
		display dialog "Next: " & theLabel & " (" & i & " of " & total & ")." with title "Robot sign-in" buttons {"Stop here", "Open now"} default button "Open now" cancel button "Stop here" giving up after 3
	on error number -128
		return false
	end try
	return true
end goOn

-- Tell the AI Agents page (25 Sep 2026). Its Robot sign-ins panel reads one row that the
-- estate-status job rewrites every ten minutes; this rewrites just that row now, detached,
-- so the page shows "You signed in" within a minute instead of up to ten.
on refreshPanel()
	try
		sh("/usr/bin/python3 scripts/detach.py --cwd " & quoted form of repo & " -- /usr/bin/python3 scripts/estate-status.py signins > /dev/null")
	on error errMsg
		display notification "The AI Agents page could not be told: " & errMsg & " It catches up within ten minutes." with title "Robot sign-in"
	end try
end refreshPanel

-- The sign-ins held in one robot profile: robotsignin://profile/utilita-apt1 is one Duckworth
-- flat, where robotsignin://site/my.utilita.co.uk is both.
on linesForProfile(theProfile, theLines)
	set out to {}
	repeat with L in theLines
		if profileOf(L as text) is theProfile then set end of out to (L as text)
	end repeat
	return out
end linesForProfile

-- Double-click: waiting sites first; if none, offer the full list.
-- The check before the list takes up to a minute per site, and a notification
-- can be hidden (Focus, or notifications off for this app): on 25 Sep 2026 Kevin
-- saw nothing for 55 seconds and took the app for broken. A dialog that closes
-- itself after four seconds is always seen.
on sayChecking()
	display notification "Checking which sites are really signed out (up to a minute per site)…" with title "Robot sign-in"
	try
		display dialog "Robot sign-in is checking which sites need you. This can take a minute. The list opens next." with title "Robot sign-in" buttons {"OK"} default button "OK" giving up after 4
	end try
end sayChecking

on run
	if not onRobotsMac() then
		notOnRobotsMac()
		return
	end if
	sayChecking()
	refreshWaiting("")
	set liveN to announceLive()
	announceBotChecks()
	set waiting to waitingSites()
	if (count of waiting) > 0 then
		-- Every waiting site pre-selected (25 Sep 2026): with none selected, one click picked
		-- a single site and Start opened only that one, so TopCashback never opened.
		set choice to choose from list waiting with title "Robot sign-in" with prompt "These sites have work waiting and are signed out. All are selected: press Start to open them one after another (sign in, Cmd+Q, next opens)." OK button name "Start" cancel button name "Pick a site instead" default items waiting with multiple selections allowed
		if choice is not false then
			runChain(choice, liveN)
			return
		end if
	else if liveN > 0 then
		-- Every waiting site was already signed in: nothing to open, only the pickup to start.
		runChain({}, liveN)
		return
	end if
	-- Several at once (Cmd-click): the watcher's message can ask for both Utilita flats.
	set choice to choose from list ({addNewItem, replaceKeyItem} & allSites()) with title "Robot sign-in" with prompt "Which sites should the robot be signed into? Cmd-click to pick several. Pick the first line to give it a new one, or the second to replace a key." OK button name "Open" cancel button name "Cancel" with multiple selections allowed
	if choice is false then
		if liveN > 0 then runChain({}, liveN)
		return
	end if
	if (choice as list) contains replaceKeyItem then
		runReplaceKey("")
		return
	end if
	set theLines to {}
	repeat with c in choice
		if (c as text) is addNewItem then
			set theLines to theLines & askNewSite("")
		else
			set end of theLines to (c as text)
		end if
	end repeat
	if (count of theLines) is 0 and liveN is 0 then return
	runChain(theLines, liveN)
end run

-- The key register's own list: "name<TAB>what it is", one per line.
on keyLines()
	set out to {}
	repeat with ln in paragraphs of sh("/usr/bin/python3 scripts/key-register.py names")
		if (ln as text) is not "" then set end of out to (ln as text)
	end repeat
	return out
end keyLines

on keyField(theLine, n)
	set AppleScript's text item delimiters to tab
	set parts to text items of theLine
	set AppleScript's text item delimiters to ""
	if (count of parts) < n then return ""
	return item n of parts
end keyField

on runReplaceKey(keyName)
	-- Bring the box to the front. Without this a dialog from this app can wait unseen behind
	-- other windows (memory project_robot_signin_chain, 29 Sep 2026: 2 of 3 dialogs stalled
	-- without activate, 5 of 5 clean with it). It matters more now the AI Agents page links here.
	activate
	set theKeys to keyLines()
	if keyName is "" then
		set labels to {}
		repeat with ln in theKeys
			set end of labels to keyField(ln as text, 1) & "  (" & keyField(ln as text, 2) & ")"
		end repeat
		set pick to choose from list labels with title "Replace a key" with prompt "Which key are you replacing? The new one is tested before anything changes." OK button name "Next" cancel button name "Cancel"
		if pick is false then return
		set AppleScript's text item delimiters to "  ("
		set keyName to text item 1 of (item 1 of pick as text)
		set AppleScript's text item delimiters to ""
	end if
	set known to false
	repeat with ln in theKeys
		if keyField(ln as text, 1) is keyName then set known to true
	end repeat
	-- Only a name from the register's own list ever reaches a shell command.
	set nameOk to do shell script "printf %s " & quoted form of keyName & " | grep -Eq '^[A-Za-z0-9_.:-]+$' && echo yes || echo no"
	if not known or nameOk is not "yes" then
		display alert "Replace a key" message keyName & " is not in the robots' key register."
		return
	end if
	try
		set newValue to text returned of (display dialog "Paste the new key for " & keyName & "." & return & return & "It is tested before anything changes, then it reaches every copy. Nothing shows it." default answer "" with hidden answer with title "Replace a key" buttons {"Cancel", "Replace"} default button "Replace" cancel button "Cancel")
	on error number -128
		return
	end try
	set inFile to do shell script "umask 077; d=\"$HOME/.config/od/.incoming\"; mkdir -p \"$d\" && chmod 700 \"$d\" && f=$(mktemp \"$d/key.XXXXXX\") && chmod 600 \"$f\" && printf %s \"$f\""
	try
		set fh to open for access (POSIX file inFile) with write permission
		set eof fh to 0
		write newValue to fh as «class utf8»
		close access fh
	on error errMsg
		try
			close access (POSIX file inFile)
		end try
		do shell script "rm -f " & quoted form of inFile
		display alert "Replace a key" message "The pasted key could not be handed over, so nothing changed: " & errMsg
		return
	end try
	set newValue to ""
	try
		set out to shWait("/usr/bin/python3 scripts/key-register.py replace " & quoted form of keyName & " --from-file " & quoted form of inFile, "Testing the new key and updating every copy…")
		display dialog out with title "Replace a key: done" buttons {"OK"} default button "OK"
	on error errMsg number errNum
		do shell script "rm -f " & quoted form of inFile
		if errNum is -128 then
			-- Stop ends the watching, not the replace, which runs detached and may still finish
			-- (review of PR #799): say where the answer will be instead of going quiet.
			display alert "Replace a key" message "Stopped watching. The replace may still finish on its own: the Robot keys row on the AI Agents page's Estate tab says within ten minutes whether every copy took the new key."
			return
		end if
		display alert "Replace a key" message errMsg
	end try
end runReplaceKey

-- A link: robotsignin://all opens every waiting site in turn; robotsignin://site/<host> opens one;
-- robotsignin://profile/<name> opens the sign-ins held in that profile (a Utilita flat) and
-- robotsignin://add asks for a new site. The last two are the AI Agents page's panel buttons.
-- "robotsignin://" is 14 characters, so the body starts at 15 (found in review).
on bodyOf(theURL)
	return text 15 thru -1 of theURL
end bodyOf

-- Kevin's turn (30 Sep 2026): robotsignin://turn/<task id>. "Anything where I'm needed to either
-- make payment or something, we need to do it via this new process." An approved task whose
-- website step needs him (pay, file, sign, declare): the robot opens its own window, fills in
-- everything up to his step and hands it over. He does his step, closes the window, and says
-- whether it is done; a yes clears the wall so the robot checks the receipt and closes the task.
-- The task a turn/ link names, or "" if it is not exactly an Airtable record id. Nothing
-- else ever reaches a shell command.
on turnTaskId(body)
	if body does not start with "turn/" then return ""
	set taskId to text 6 thru -1 of body
	set idOk to do shell script "printf %s " & quoted form of taskId & " | grep -Eq '^rec[A-Za-z0-9]{14}$' && echo yes || echo no"
	if idOk is "yes" then return taskId
	return ""
end turnTaskId

-- A Your turn whose window never opened, written to the robot browser log as a handover-failed line with the
-- words Kevin was shown and the handover's exit code (finding 20261118-agent-dispatch-1352). Every part is quoted.
on turnFailureCommand(taskId, errNum, errMsg)
	return quoted form of nodeBin() & " scripts/agent-browser.js handover-failed --task " & quoted form of taskId & " --code " & quoted form of (errNum as text) & " --message " & quoted form of ("The robot's window could not open: " & errMsg)
end turnFailureCommand

on runTurn(taskId)
	-- Same reason as runReplaceKey: the AI Agents page links robotsignin://turn/<task> here, and
	-- every dialog and alert below would otherwise wait unseen behind another window.
	activate
	if taskId is "" then
		display alert "Your turn" message "That link does not name a task."
		return
	end if
	set planFile to "/Users/kevinbrittain/knowledge-os/handover/" & taskId & ".json"
	try
		set info to sh(quoted form of nodeBin() & " -e " & quoted form of "const p=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));process.stdout.write(String(p.label||p.site||'this task').replace(/[|]/g,'/')+' | '+String(p.why||'do your step').replace(/[|]/g,'/'))" & " " & quoted form of planFile)
	on error
		display alert "Your turn" message "The robot has no plan ready for this task yet. The button appears on the AI Agents page when it has."
		return
	end try
	set theLabel to fieldOf(info, 1)
	set theWhy to fieldOf(info, 2)
	try
		display dialog "Your turn: " & theLabel & return & return & "The robot opens its own window and fills everything in. When the green bar says Your turn, you " & theWhy & ". Close the window when you have finished: while it is open, the other robots wait." & return & return & "Have 10 free minutes?" with title "Your turn" buttons {"Not now", "Start"} default button "Start" cancel button "Not now"
	on error number -128
		return
	end try
	try
		shWait(quoted form of nodeBin() & " scripts/agent-browser.js handover --task " & quoted form of taskId, "")
	on error errMsg number errNum
		-- 3: the robot got stuck but the window was still his; anything else never opened it.
		if errNum is not 3 then
			-- Logged before the alert (finding 20261118-agent-dispatch-1352): on 18 Nov this alert was the only trace.
			try
				sh(turnFailureCommand(taskId, errNum, errMsg))
			on error logErr
				set errMsg to errMsg & return & return & "This could not be written to the robot's log either: " & logErr
			end try
			display alert "Your turn" message "The robot's window could not open: " & errMsg
			return
		end if
	end try
	set finished to false
	try
		display dialog "Did you finish your step for " & theLabel & "?" with title "Your turn" buttons {"Not yet", "Yes, done"} default button "Yes, done" cancel button "Not yet"
		set finished to true
	on error number -128
		set finished to false
	end try
	try
		if finished then
			shWait("/usr/bin/python3 scripts/agent-dispatch.py unblock " & quoted form of taskId & " --evidence " & quoted form of ("Kevin finished his turn in the robot's window (" & theWhy & "), confirmed in the Robot sign-in app."), "Telling the robot you have finished…")
			-- Retire the plan, so the button goes and a later wall on this task cannot bring it back (review).
			-- Its own try: the task is already recorded, so a failed move must not say it was not (review round 2).
			try
				-- A plan the rent check already removed (a step it closed while his answer was outstanding) is not a failure.
				sh("mkdir -p /Users/kevinbrittain/knowledge-os/handover/done && if [ -f " & quoted form of planFile & " ]; then mv " & quoted form of planFile & " " & quoted form of ("/Users/kevinbrittain/knowledge-os/handover/done/" & taskId & "-" & (do shell script "date +%Y%m%d-%H%M") & ".json") & "; fi")
			on error errMsg
				display alert "Your turn" message "Recorded as done. The plan file could not be tidied away, so the button may show again until the next sweep: " & errMsg
			end try
			display notification "Done. The robot checks the receipt and closes the task." with title "Your turn"
		else
			shWait("/usr/bin/python3 scripts/agent-dispatch.py annotate " & quoted form of taskId & " --note " & quoted form of "Your turn window closed without Kevin finishing. The task stays his, and the Your turn button stays on the AI Agents page.", "")
		end if
	on error errMsg
		display alert "Your turn" message "Your answer could not be recorded on the task: " & errMsg
	end try
	refreshPanel()
end runTurn

on open location theURL
	if not onRobotsMac() then
		notOnRobotsMac()
		return
	end if
	-- Every link from the AI Agents page ends in a dialog or an alert somewhere below, so the app
	-- comes forward once, here, rather than at each of them (second reviewer of PR 1015).
	activate
	set body to bodyOf(theURL)
	if body is "key" or body starts with "key/" then
		if body is "key" then
			runReplaceKey("")
		else
			runReplaceKey(text 5 thru -1 of body)
		end if
		return
	end if
	if body starts with "turn/" then
		runTurn(turnTaskId(body))
		return
	end if
	if body starts with "add" then
		set theLines to askNewSite(wallAddHost(body))
		if (count of theLines) > 0 then runChain(theLines, 0)
		return
	end if
	if body starts with "profile/" then
		set wantProfile to text 9 thru -1 of body
		set theLines to linesForProfile(wantProfile, allSites())
		if (count of theLines) is 0 then
			display alert "Unknown sign-in" message wantProfile & " is not on the robot's sign-in list."
			return
		end if
		runChain(theLines, 0)
		return
	end if
	if body starts with "all" then
		sayChecking()
		refreshWaiting("")
		set liveN to announceLive()
		announceBotChecks()
		set waiting to waitingSites()
		set unknown to unknownWaiting()
		if (count of unknown) > 0 then
			set AppleScript's text item delimiters to "; "
			display notification ((count of unknown) as text) & " task(s) name a site the robot cannot sign into: " & (unknown as text) with title "Robot sign-in: not on the list"
			set AppleScript's text item delimiters to ""
		end if
		if (count of waiting) is 0 then
			if liveN > 0 then
				runChain({}, liveN)
			else
				sayDone("Nothing is waiting on a sign-in the robot can use.")
			end if
			return
		end if
		runChain(waiting, liveN)
		return
	end if
	if body starts with "site/" then
		set wantHost to text 6 thru -1 of body
		-- The card links the host from the agent's own URL (www.pingen.com); the
		-- robot's entry may be a sibling (app.pingen.com). Resolve it the way
		-- signin-waiting does before giving up.
		try
			set wantHost to sh("/usr/bin/python3 scripts/agent-dispatch.py signin-site --url " & quoted form of ("https://" & wantHost & "/") & " --site " & quoted form of wantHost)
		on error
			-- leave wantHost as it came; the exact match below still applies
		end try
		-- Check the session before opening anything: a site the robot is already
		-- signed into has its tasks handed back by this call and gets no window.
		display notification "Checking whether the robot is already signed in to " & wantHost & "…" with title "Robot sign-in"
		refreshWaiting(wantHost)
		set liveN to announceLive()
		if liveHosts() contains wantHost then
			runChain({}, liveN)
			return
		end if
		if readWaiting("for(const g of (d.botCheck||[]))console.log(g.host)") contains wantHost then
			announceBotChecks()
			return
		end if
		-- Every sign-in on that host, in turn: robotsignin://site/my.utilita.co.uk opens both flats.
		set matches to {}
		repeat with L in allSites()
			if fieldOf(L as text, 2) is wantHost then set end of matches to (L as text)
		end repeat
		if (count of matches) > 0 then
			runChain(matches, liveN)
			return
		end if
		display alert "Unknown site" message wantHost & " is not on the robot's sign-in list."
		return
	end if
	-- A link this app does not know says so, never nothing (review, 25 Sep 2026: an older app
	-- met the page's profile/ and add links and silently did nothing).
	display alert "Robot sign-in" message "This link is not one the app knows: " & theURL & ". Rebuild the app with scripts/build-robot-signin.sh if the AI Agents page is newer."
end open location
