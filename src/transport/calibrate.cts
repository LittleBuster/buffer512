import type {TransferProfile} from '../shared/ui-types';
import type {TransferIO,Progress,CalibrationTiming} from './transport.cjs';
import {randomBytes,createHash} from 'node:crypto';
import {shake256} from '@noble/hashes/sha3';
import {performance} from 'node:perf_hooks';
import {setTimeout as pause} from 'node:timers/promises';
import {validate} from './profile.cjs';

type Kind='P'|'Q'|'U';
class CalibrationCancelled extends Error {
  override name='AbortError';
}
// The Ubuntu side runs the test. The Mac only responds while its test view is armed.
// A session is fresh even when a previous run left a message on either clipboard.
// Electron's node:crypto lacks SHAKE256. Keep probe bytes identical to SpiceBridge512.
const MIN=128, MAX=65536, now=()=>performance.now();
const token=()=>randomBytes(8).toString('hex');
const hash=(t:string)=>createHash('sha256').update(t).digest('hex').slice(0,12);
const clamp=(v:number,lo:number,hi:number)=>Math.min(hi,Math.max(lo,Math.round(v)));
const percentile=(a:number[],p:number)=>[...a].sort((a,b)=>a-b)[Math.ceil(a.length*p)-1];
const direction=(bytes:number)=>({bytes,atLeast:bytes===MAX,packet:Math.min(4096,bytes-12)});
const disconnected='Связь прервалась. Проверь автоматический обмен коротким текстом в обе стороны и повтори тест.';
const unreliable='Не получилось подтвердить границу размера. Проверь стабильность связи и повтори тест.';
function patterned(header:string,n:number){
  if(n<112 || n>MAX || !Number.isInteger(n))throw Error('Размер пробы вне диапазона.');
  const data=Buffer.from(shake256(header,{dkLen:Math.ceil((n-header.length)*3/4)})).toString('base64url');
  return header+data.slice(0,n-header.length);
}
function report(p:TransferProfile) {
  return [p.up.bytes,p.down.bytes,p.rtt,p.p95,p.interval,p.retry,p.rate,p.samples,p.measuredAt].join(' ');
}
function unpack(s:string) {
  if(!/^\d{1,16}( \d{1,16}){8}$/.test(s))return;
  const [a,b,rtt,p95,interval,retry,rate,samples,measuredAt]=s.split(' ').map(Number);
  const p={up:direction(a),down:direction(b),rtt,p95,interval,retry,rate,samples,measuredAt};
  return validate(p)&&report(p)===s&&p95>=rtt?p:undefined;
}
async function calibrate(io:TransferIO,platform:string,progress:Progress,options:CalibrationTiming={}):Promise<TransferProfile>{
  const {hello=30000,idle=120000,rounds=21,finish=3000}=options;
  const update=(s:string,n:number)=>progress(s,n,100);
  if(platform==='darwin') {
    update('Жду запуска теста на Ubuntu…',0);
    let deadline=now()+idle,client='',sid='',result,verified;
    while(now()<deadline){
      const line=await io.read();
      if(!line.startsWith('T51 '))continue;
      if(/^T51 H [a-f0-9]{16}$/.test(line)){
        if(client!==line.slice(6)){
          client=line.slice(6); sid=token();result=null;verified='';
          io.signalCancel?.('T51 '+sid+' X');
          update('Проверяю связь с Ubuntu…',4);
        }
        await io.write('T51 R '+client+' '+sid);
        deadline=now()+idle;
        continue;
      }
      if(!sid||!line.startsWith('T51 '+sid+' '))continue;
      const body=line.slice(5+sid.length);
      if(body==='X')throw new CalibrationCancelled('Тест остановлен на Ubuntu.');
      if(result&&body==='F '+verified){update('Измерения завершены',100);return result}
      if(body.startsWith('Z ')&&line.length<=MIN){
        const val=body.slice(2,-13), p=unpack(val);
        if(!p||body.slice(-12)!==hash(sid+val))continue;
        result=p;verified=hash(sid+val);
        await io.write('T51 '+sid+' V '+verified);
        update('Подтверждаю результаты…',99);
        deadline=now()+Math.max(finish,4*result.retry);
        continue;
      }
      if(result)continue;
      const m=/^([UPQ]) (\d{1,5}) (\d{3,5}) (\d{1,2}) /.exec(body);
      if(!m)continue;
      const [,kind,id,sn,step]=m,n=Number(sn);
      if(n<(kind==='P'?112:MIN)||n>MAX)continue;
      const name='T51 '+sid+' ',head=name+m[0];
      if(kind==='Q'){
        if(line!==head+'?')continue;
        update('Mac → Ubuntu · проверяю '+n+' Б',+step);
        await io.write(patterned(name+'D '+id+' '+sn+' ',n));
      }else{
        const expected=patterned(head,n);
        const ok=line===expected;
        const got=expected.startsWith(line)?line.length:0;
        update(kind==='P'?'Измеряю время подтверждения…':'Ubuntu → Mac · проверяю '+n+' Б',+step);
        await io.write(name+(ok?'A ':'N ')+id+' '+got+' '+hash(line));
      }
      deadline=now()+idle;
    }
    // The full result was validated before V. A missing final F only costs a grace period.
    if(result){update('Измерения завершены',100);return result}
    throw Error(client?disconnected:'Ubuntu не ответила. Включи ожидание на Mac и начни тест на Ubuntu.');
  }

  update('Ищу вторую копию приложения на Mac…',1);
  const client=token(),prefix='T51 R '+client+' ';
  let sid='',seq=0,next=0;
  const end=now()+hello;
  while(now()<end){
    if(now()>=next){await io.write('T51 H '+client);next=now()+Math.min(750,hello/3)}
    const s=await io.read();
    if(s.startsWith(prefix)&&/^[a-f0-9]{16}$/.test(s.slice(prefix.length))){sid=s.slice(prefix.length);break}
  }
  if(!sid)throw Error('Mac не ответил. Нажми «Ждать тест» на Mac и проверь синхронизацию буфера в обе стороны.');
  const label='T51 '+sid+' ';
  io.signalCancel?.(label+'X');
  let timeout=options.timeout??1600;
  let step=4;
  const status=(s:string,p:number)=>{step=clamp(p,1,99);update(s,step)};
  async function once(kind:Kind,n:number):Promise<{ok:true;ms:number}|{ok:false;hint:number}>{
    const id=++seq,header=label+kind+' '+id+' '+n+' '+step+' ';
    const query=kind==='Q', frame=query?header+'?':patterned(header,n);
    const expected=query?patterned(label+'D '+id+' '+n+' ',n):label+'A '+id+' '+n+' '+hash(frame);
    const negative=query?label+'D '+id+' '+n+' ':label+'N '+id+' ';
    const started=now();
    await io.write(frame);
    while(now()-started<timeout) {
      const s=await io.read();
      if(s===expected)return {ok:true,ms:now()-started};
      if(s===label+'X')throw new CalibrationCancelled('Тест остановлен на Mac.');
      if(s.startsWith(negative)){
        const got=query?(expected.startsWith(s)?s.length:0):Number(s.slice(negative.length).split(' ')[0]);
        return {ok:false,hint:got>=MIN&&got<n?got:0};
      }
    }
    return {ok:false,hint:0};
  }
  async function reliable(kind:Kind,n:number){
    for(let i=0;i<3;i++){
      const r=await once(kind,n);
      if(r.ok)return r;
    }
    throw Error(n===MIN?disconnected:unreliable);
  }
  async function measure(kind:'U'|'Q',base:number){
    const title=kind==='U'?'Ubuntu → Mac':'Mac → Ubuntu';
    let count=0;
    async function probe(n:number){
      status(title+' · проверяю '+n.toLocaleString('ru-RU')+' Б',base+Math.min(29,++count*2));
      const first=await once(kind,n);
      if(first.ok)return first;
      const second=await once(kind,n);
      if(second.ok)return second;
      // Silence alone is not evidence that the limit has been reached.
      if(!second.hint)await reliable('P',MIN);
      return second;
    }
    await reliable(kind,MIN);
    let lo=MIN,hi=MAX+1;
    while(lo+1<hi){
      const mid=hi===MAX+1?Math.min(lo*2,MAX):Math.floor((lo+hi)/2);
      const r=await probe(mid);
      if(r.ok){lo=mid;continue}
      hi=mid;
      // For a truncated probe, verify the prefix length and the next byte directly.
      if(r.hint>=lo&&r.hint<hi){
        if(r.hint>lo&&(await probe(r.hint)).ok)lo=r.hint;
        if(lo===r.hint&&lo+1<hi){
          if((await probe(lo+1)).ok)lo++;
          else hi=lo+1;
        }
      }
    }
    count=15;
    status(title+' · подтверждаю границу '+lo.toLocaleString('ru-RU')+' Б',base+29);
    for(let j=0;j<2;j++)await reliable(kind,lo);
    if(lo<MAX&&(await probe(lo+1)).ok)throw Error(unreliable);
    return direction(lo);
  }
  try{
    status('Проверяю короткие сообщения…',4);
    const warm=[];
    for(let i=0;i<4;i++)warm.push((await reliable('P',MIN)).ms);
    timeout=options.timeout??clamp(4*Math.max(...warm)+90,360,6000);
    const up=await measure('U',5), down=await measure('Q',35);
    // Compare three minimum start spacings. ACK time is part of each spacing.
    const n=up.packet, measured:number[]=[], candidates=[];
    const requested=Math.max(9,Math.min(60,rounds));
    const per=Math.ceil(requested/3);
    const add=(ms:number)=>measured.push(Math.max(1,Math.ceil(ms)));
    const ref=percentile(warm,.5);
    for(let k=0;k<3;k++){
      const estimate=measured.length?percentile(measured,.5):ref;
      const gap=clamp(k===0?.85*ref:k===1?estimate*1.12:Math.max(1.40*estimate,percentile(measured,.95)*1.12),1,3000);
      const times=[];
      let previous=0,actualStart=now();
      for(let j=0;j<per;j++){
        const i=k*per+j;
        status('Измеряю скорость · '+(i+1)+' из '+(3*per),66+30*i/(3*per));
        const remain=previous+gap-now();
        if(previous&&remain>0)await pause(remain);
        previous=now();
        const r=await once('P',n);
        if(r.ok) {add(r.ms);times.push(r.ms)}
        else await reliable('P',MIN);
      }
      if(!times.length)throw Error(disconnected);
      candidates.push({gap,ok:times.length,rate:times.length*n*1000/(now()-actualStart)});
    }
    const best=candidates.sort((a,b)=>b.ok-a.ok||b.rate-a.rate)[0];
    if(best.ok<per)throw Error('Не удалось найти устойчивый интервал. Повтори тест при стабильном соединении.');
    const rtt=percentile(measured,.5),p95=percentile(measured,.95);
    const interval=best.gap;
    const retry=clamp(Math.max(p95*2.5+50,interval+100),200,8000);
    const profile={up,down,rtt,p95,interval,retry,rate:clamp(best.rate,1,10000000),samples:measured.length,measuredAt:Date.now()};
    if(!validate(profile))throw Error(unreliable);
    status('Сверяю результаты с Mac…',98);
    const val=report(profile),checksum=hash(sid+val);
    for(let i=0;i<4;i++){
      await io.write(label+'Z '+val+' '+checksum);
      const deadline=now()+timeout;
      while(now()<deadline){
        const reply=await io.read();
        if(reply===label+'X')throw new CalibrationCancelled('Тест остановлен на Mac.');
        if(reply===label+'V '+checksum){
          await io.write(label+'F '+checksum);
          update('Измерения завершены',100);
          return profile;
        }
      }
    }
    throw Error(disconnected);
  }catch(e){
    if(!(e instanceof CalibrationCancelled))try{await io.write(label+'X')}catch{}
    throw e;
  }
}
export {calibrate,CalibrationCancelled,MAX,patterned};
