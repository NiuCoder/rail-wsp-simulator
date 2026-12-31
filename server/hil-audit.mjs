// TRDP sequence numbers are per publisher and ComID. A new epoch requires
// explicit re-synchronisation; a late packet must never restart a watchdog.
export class Channels {
  stats = {};
  constructor(maxSameLifeFrames = 2) {
    this.maxSameLifeFrames = maxSameLifeFrames;
  }
  accept(id, seq, life, source, expected) {
    const s = this.stats[id] ??= {accepted:0, duplicate:0, late:0, gaps:0, foreign:0, sameLife:0, consecutiveSameLife:0, frozen:0, maxInterval:0};
    const publisher = expected || this.source;
    if (publisher && source !== publisher) {
      s.foreign++;
      return 'foreign';
    }
    const now = performance.now();
    if (s.accepted) {
      const sequenced = seq != null && s.seq != null;
      const ds = sequenced ? (seq - s.seq) >>> 0 : 1;
      const dl = (life - s.life) & 65535;
      if (!ds || (!sequenced && !dl)) { s.duplicate++; return 'duplicate'; }
      if (ds >= 0x80000000 || dl >= 0x8000) { s.late++; return 'late'; }
      if (!dl) {
        s.sameLife++;
        if (++s.consecutiveSameLife > this.maxSameLifeFrames) {
          s.frozen++;
          return 'frozen';
        }
      } else s.consecutiveSameLife = 0;
      s.gaps += ds - 1;
      s.interval = Math.round(now-s.at);
      s.maxInterval = Math.max(s.maxInterval,s.interval);
    }
    this.source ??= source;
    s.source ??= source;
    s.at = now;
    s.accepted++;
    s.seq = seq;
    s.life = life;
    return 'ok';
  }
}

const limit = 60000;
export class HilAudit {
  rows = [];
  count = 0;
  epoch = 0;
  invalid = false;
  start = Date.now();
  origin = performance.now();
  sessionId = crypto.randomUUID();
  endedAt = null;
  endedReason = null;
  constructor(clock, publish) { this.clock = clock; this.publish = publish; }
  end(reason) {
    if (this.endedAt !== null) return;
    this.mark(reason);
    this.endedAt = Date.now();
    this.endedReason = reason;
    this.publish?.({end:{endedAt:this.endedAt, endedReason:reason}});
  }
  metadata() {
    return {sessionId:this.sessionId, active:this.endedAt === null, controllerSource:'hardware',
      protocol:'trdp-scb-bmc', endedAt:this.endedAt, endedReason:this.endedReason};
  }
  push(data) {
    if (this.endedAt !== null) return;
    const n = ++this.count;
    const row = {n,ms:Math.round((performance.now()-this.origin)*1000)/1000,
      ...this.clock(),epoch:this.epoch,invalid:this.invalid,...data};
    if (this.publish) {
      const session = n === 1 ? {sessionId:this.sessionId,start:this.start,config:this.config} : undefined;
      this.publish({session,row});
    } else this.append(row);
  }
  append(row) {
    this.count = row.n;
    this.epoch = row.epoch;
    this.invalid = row.invalid;
    this.rows[(row.n-1)%limit] = row;
  }
  mark(event, reset=false) {
    if (reset) { this.epoch++; this.invalid=false; }
    this.push({event});
  }
  packet(dir,id,packet,info) {
    this.push({dir,id,hex:packet.toString('hex'),...info});
  }
  get first() { return Math.max(1,this.count-limit+1); }
  // Only fetch the visible samples. Never broadcast the ring on the state socket.
  samples(after) {
    const rows=[];
    for(let n=this.count;n>after && n>=this.first && rows.length<400;n--){
      const row=this.rows[(n-1)%limit];
      if(row.epoch!==this.epoch) break;
      if(row.sample) {
        const {hex,...view}=row;
        rows.push(view);
      }
    }
    return {...this.metadata(),start:this.start,epoch:this.epoch,cursor:this.count,rows:rows.reverse()};
  }
  async export(res) {
    // Snapshot references before yielding so wraparound cannot splice two windows.
    const last=this.count, first=this.first, rows=this.rows.slice();
    res.writeHead(200,{'content-type':'application/x-ndjson','cache-control':'no-store',
      'content-disposition':'attachment; filename="RailLab-TRDP-'+this.start+'.jsonl"'});
    res.write(JSON.stringify({...this.metadata(),startUtc:new Date(this.start),first,last,overwritten:first-1,config:this.config})+'\n');
    for(let n=first;n<=last && !res.destroyed;){
      let text='';
      for(let i=0;i<64 && n<=last;i++,n++)text+=JSON.stringify(rows[(n-1)%limit])+'\n';
      if(!res.write(text)) {
        await new Promise(resolve=>{
          function done(){res.off('drain',done);res.off('close',done);resolve();}
          res.once('drain',done);res.once('close',done);
        });
      }
      await new Promise(resolve=>setImmediate(resolve));
    }
    res.end();
  }
}
