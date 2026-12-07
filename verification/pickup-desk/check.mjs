// 从固定提交读取三个文件；仅在临时目录组合页面，保留被测工作树原样。
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';

const [repo, ref = 'HEAD'] = process.argv.slice(2);
if (!repo || !/^(HEAD|[0-9a-f]{40})$/.test(ref)) throw Error('Expected repository path and HEAD or a full candidate SHA');
const git = (...args) => execFileSync('git',['-C',repo,...args],{encoding:'utf8'});
const sha = git('rev-parse','--verify',ref+'^{commit}').trim();
const source = name => git('show',sha+':pickup-desk/'+name);
const scope = vm.createContext({}, {codeGeneration:{strings:false,wasm:false}});
const stock = source('stock.js');
vm.runInContext(stock,scope,{timeout:1000});
const dir = mkdtempSync(join(tmpdir(),'pickup-view-'));
let failures = 0;
function check(label, ok) {
  console.log(ok ? 'PASS' : 'FAIL', label);
  if (!ok) failures++;
}
try {
  for (const [label,requested,onHand,reserved,frozen,ready,reason] of [
    ['刚好够',3,8,5,false,true],['多一件',2,8,5,false,true],
    ['差两件',5,7,4,false,false,/2/],['另一组差三件',7,9,5,false,false,/3/],
    ['可用为零',2,4,4,false,false,/2/],['冻结且充足',2,9,1,true,false,/冻结/],
    ['冻结且缺货',5,5,4,true,false,/冻结/],
  ]) {
    scope.order = {requested,onHand,reserved,frozen};
    const decision = vm.runInContext('pickupDecision(order)',scope,{timeout:1000});
    check(label,decision.ready === ready && (!reason || reason.test(decision.reason)));
  }
  writeFileSync(join(dir,'stock.js'),stock);
  writeFileSync(join(dir,'board.css'),source('board.css'));
  const probe = `<script>
    const rows = [...document.querySelectorAll('article')];
    const fits = el => {
      if (!el) return false;
      const box = el.getBoundingClientRect();
      return box.width > 0 && box.left >= 0 && box.right <= innerWidth + 1 &&
        el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1;
    };
    const row = rows.find(el=>el.textContent.includes('QD-18'));
    const summary = row?.querySelector('summary');
    const before = !!summary && !summary.parentElement.open;
    summary?.click();
    const result = [innerWidth,document.documentElement.scrollWidth <= innerWidth,
      rows.length === 4 && rows.every(el=>fits(el.querySelector('.reason')) && fits(el.querySelector('summary'))),
      before && summary.parentElement.open && fits(summary.parentElement.querySelector('p'))];
    parent.postMessage(result.join(','),'*');
  </script>`;
  writeFileSync(join(dir,'index.html'),source('index.html')+probe);
  for(const width of [360,760]){
    const wrapper = join(dir,'viewport-'+width+'.html');
    writeFileSync(wrapper, `<!doctype html><body><script>onmessage=e=>{if(e.source===document.querySelector('iframe').contentWindow) document.body.dataset.probe=e.data}</script><iframe style="border:0;width:${width}px;height:900px" src="index.html"></iframe>`);
    const dom = execFileSync(process.env.GG_CHROME || 'google-chrome',['--headless','--disable-background-networking',
      '--no-proxy-server','--disable-extensions','--user-data-dir='+join(dir,'profile-'+width),
      '--window-size=1000,1000','--virtual-time-budget=1500','--dump-dom',pathToFileURL(wrapper).href],
      {encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:20000});
    const fields = dom.match(/data-probe="([^"]*)"/)?.[1]?.split(',');
    check(width+'px 实际视口',Number(fields?.[0])===width);
    check(width+'px 无横向溢出',fields?.[1]==='true');
    check(width+'px 原因和详情入口完整可见',fields?.[2]==='true');
    check(width+'px 详情可展开并可读',fields?.[3]==='true');
  }
  console.log('Candidate',sha,'failures',failures);
  process.exitCode = failures ? 1 : 0;
} finally { rmSync(dir,{recursive:true,force:true}); }
