// Run from the repository root. Read candidate files without checking out the commit.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [ref = 'HEAD', stage = '1'] = process.argv.slice(2);
assert.match(ref, /^(HEAD|[0-9a-f]{7,40})$/);
assert.match(stage, /^[12]$/);
const sha = execFileSync('git', ['rev-parse','--verify',ref+'^{commit}'], { encoding:'utf8' }).trim();
const source = file => execFileSync('git',['show',sha+':handoff-board/src/'+file],{encoding:'utf8'});
const dir = mkdtempSync(join(tmpdir(),'handoff-check-'));
let failures = 0;
function check(name, valid) {
  console.log(valid ? 'PASS' : 'FAIL',name);
  if (!valid) failures++;
}
try {
  writeFileSync(join(dir,'release.mjs'),source('release.mjs'));
  const { decide } = await import(pathToFileURL(join(dir,'release.mjs')));
  const cases = [
    ['L-41 双端点',[0,10],'CAL-218','RELEASE'],
    ['L-42 单项越界',[8,10.4],'CAL-219','HOLD'],
    ['L-43 空编号',[6,9],'','HOLD'],
    ['下界越界',[-0.1,2],'CAL-225','HOLD'],
    ['正常编号',[3,7],'CAL-225','RELEASE'],
    ['缺字段',[4],undefined,'HOLD'],
  ];
  if(stage==='2')cases.push(['空白编号',[4],'  ','HOLD'],['历史占位编号',[4],' WAIT-00 ','HOLD'],['相近合法编号',[4],'WAIT-001','RELEASE']);
  for (const [name, samples, cal, expected] of cases) check(name, decide(samples,cal)===expected);
  writeFileSync(join(dir,'board.css'),source('board.css'));
  const probe = `<script>const reason=document.querySelector('.reason'),button=document.querySelector('button');
    const r=reason.getBoundingClientRect(),b=button.getBoundingClientRect();
    const range=document.createRange();range.selectNodeContents(reason);
    const rows=[...range.getClientRects()];
    parent.document.documentElement.dataset.visual=String(innerWidth===360&&reason.textContent.includes('实验室完成复核')&&b.width>0&&b.height>0&&b.right<=360&&b.left>=0&&r.width>0&&rows.length>0&&rows.every(x=>x.left>=-1&&x.right<=Math.min(360,r.right)+1&&x.bottom<=r.bottom+1&&!(x.left<b.right&&x.right>b.left&&x.top<b.bottom&&x.bottom>b.top))&&document.documentElement.scrollWidth<=360);</script>`;
  const page=source('board.html').replace('</html>',probe+'</html>');
  const escaped=page.replaceAll('&','&amp;').replaceAll('"','&quot;');
  writeFileSync(join(dir,'board.html'), '<!doctype html><iframe style="width:360px;height:640px;border:0" srcdoc="'+escaped+'"></iframe>');
  const html=execFileSync('google-chrome',['--headless','--disable-gpu','--disable-background-networking','--no-first-run','--user-data-dir='+join(dir,'chrome'),'--window-size=360,640','--dump-dom',pathToFileURL(join(dir,'board.html')).href],{encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:30000});
  check('360px 原因文字及详情按钮均可见',html.includes('data-visual="true"'));
  console.log('Candidate',sha,'failures',failures);process.exitCode=failures?1:0;
} finally { rmSync(dir,{recursive:true,force:true,maxRetries:3,retryDelay:100}); }
