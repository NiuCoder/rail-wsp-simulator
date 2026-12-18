import { mkdirSync, writeFileSync } from 'node:fs';
import { Simulation } from '../src/physics.mjs';
import { createV2Board } from '../src/v2-board.mjs';
import { reentryCase } from '../src/v2-cases.mjs';

const dir = 'output/V2-SIL/';
mkdirSync(dir, { recursive: true });
const summary = ['case,scenario,kmh,low_mu,inertia,apply_tau,stop_s,distance_m,peak_slip_pct,max_axle_lock_s,flagged_axes,all_flag_scans,up_0_to_50_while_flagged,reenter_25_to_50,first_reenter_ms,first_axis'];
function run(name, config, inject, horizon = 45000) {
  const sim = new Simulation({handlePosition:-100, ...config});
  const board = createV2Board();
  const rows = ['ms,axis,car_kmh,wheel_kmh,ref_kmh,mu,slip_pct,state,valid,feedback_N,flag,ratio_pct,target_next_interval_N,actual_N,heavy,recovering,feedback_fault,all_slide,force2'];
  const lock = [0,0,0,0], flagged = new Set();
  let peak = 0, jumps = 0, rises = 0, first = [], all = 0, prev, snap = sim.snapshot();
  for (let ms=0; ms<horizon; ms++) {
    const faults = inject?.(ms) ?? undefined;
    const raw = board.command(sim, faults);
    // Plant-only counterfactual. Keep the original controller running, hold one input for 150 ms.
    const forces = name==='hold_comparison' && ms>=4170 && ms<4320 ? [5000,...raw.slice(1)] : raw;
    if (ms%30===0) {
      const d = board.diagnostics;
      if (d.all) all++;
      snap.axles.forEach((a,i) => {
        if (d.flags[i]) flagged.add(i+1);
        if (prev && d.flags[i] && d.ratios[i]===50) {
          if (prev.flags[i] && prev.ratios[i]===0) jumps++;
          if (!prev.flags[i] && prev.ratios[i]===25) {
            if (!rises++) first=[ms,i+1];
          }
        }
        if (name!=='grid') rows.push([ms,i+1,snap.speedKmh,a.wheelSpeedKmh,d.referenceKmh,a.peakMu,100*a.slip,a.state,
          !faults?.invalid?.[i],faults?.feedbackN?.[i]??a.brakeTargetN,d.flags[i],d.ratios[i],forces[i],a.brakeForceN,
          d.heavy[i],d.recovering[i],d.faults[i],d.all,d.force2].map(v=>typeof v==='number'?+v.toFixed(5):v).join(','));
      });
      prev=d;
    }
    snap = sim.step(.001,forces);
    for (let i=0;i<4;i++) {
      if (snap.axles[i].state==='locked') lock[i]++;
      peak=Math.max(peak,snap.axles[i].slip);
    }
    if (snap.stopped) break;
  }
  const c=sim.config;
  if (name!=='grid') writeFileSync(dir+name+'.csv',rows.join('\n')+'\n');
  summary.push([name,c.scenario,c.initialSpeedKmh,c.lowMu,c.inertia,c.actuatorTau,snap.stopped?snap.time.toFixed(3):'',
    snap.distance.toFixed(3),(100*peak).toFixed(3),Math.max(...lock)/1000,flagged.size,all,jumps,rises,first[0],first[1]].join(','));
  if (name!=='grid') console.log(summary.at(-1));
}
for (const scenario of ['dry','single','multi','all','patch']) run(scenario,{scenario});
run('reentry',reentryCase);
run('hold_comparison',reentryCase);
run('no_zone',{...reentryCase,zones:[]});
run('short_zone',{...reentryCase,zones:[{...reentryCase.zones[0],end:74.3}]});
run('reference_loss',{scenario:'patch',lowMu:0.01,actuatorTau:0.04});
run('invalid',{},ms=>ms>=2100 && ms<4200?{invalid:[true]}:null);
run('offline_zero',{},ms=>ms>=2100 && ms<8100?{feedbackN:[0]}:null);
run('stale',{},ms=>ms>=2100?{feedbackN:[20000]}:null);
run('brief',{lowAdhesionEnd:2.05});
for(const actuatorTau of [0.2,0.04]) for(const lowMu of [.005,.01,.02,.03,.04,.05,.06,.08,.1,.12])
  for(const scenario of ['single','multi','patch']) for(const initialSpeedKmh of [80,50,120])
    run('grid',{scenario,lowMu,initialSpeedKmh,actuatorTau},null,60000);
writeFileSync(dir+'summary.csv',summary.join('\n')+'\n');
