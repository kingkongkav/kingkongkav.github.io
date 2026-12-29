// Builds /hyroxbrisbane2027-jin/index.html for Kav's Hyrox partner.
// Inputs (made by the daily task): notion.txt (the Hybrid/Hyrox Training page as fetched from Notion)
// and events.json ([{summary,start,location}] from the calendar, next 60 days).
// Run with: TZ=Australia/Sydney node _tools/hyrox-jin/build.mjs <notion.txt> <events.json>
// Only training names, run distance and pace, and gym session length are published.
import {readFileSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';import {fileURLToPath} from 'node:url';
const here=dirname(fileURLToPath(import.meta.url)),root=join(here,'..','..');
const [notionPath,eventsPath]=process.argv.slice(2);
if(!notionPath)throw new Error('usage: build.mjs notion.txt events.json');
const notion=readFileSync(notionPath,'utf8');if(!notion.includes('Training log'))throw new Error('notion.txt has no Training log section');
const events=eventsPath?JSON.parse(readFileSync(eventsPath,'utf8')):[];
const tpl=readFileSync(join(here,'template.html'),'utf8');
const core=tpl.slice(tpl.indexOf('/*CORE*/')+8,tpl.indexOf('/*ENDCORE*/'));
const F=new Proxy(function(){},{get:(t,k)=>k==='style'?{}:k===Symbol.toPrimitive?()=>'':F,apply:()=>F,set:()=>true});
const sandbox=new Function('document','setInterval','NOTION','EVENTS',core+';readH(NOTION);return build(EVENTS)');
const S=sandbox({getElementById:()=>F,createElement:()=>F},()=>0,notion,events);
const snap=JSON.stringify(S).replace(/</g,'\\u003c');
writeFileSync(join(root,'hyroxbrisbane2027-jin','index.html'),tpl.replace('SNAPSHOT_PLACEHOLDER','const SNAP='+snap+';'));
console.log(`built: ${S.wkKm} km this week, ${S.wkRuns} runs, ${S.log.length} log entries, next with Jin: ${S.next?S.next.start:'none'}`);
