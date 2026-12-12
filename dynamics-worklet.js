const crossovers=[120,500,2000,6500]
const dbToGain=db=>10**(db/20)
const gainToDb=gain=>20*Math.log10(Math.max(1e-9,gain))
class FiveBandDynamics extends AudioWorkletProcessor {
  constructor(){
    super()
    this.filters=[new Float64Array(4),new Float64Array(4)]
    this.coefficients=crossovers.map(f=>1-Math.exp(-2*Math.PI*f/sampleRate))
    // Per band and stage: mean square (RMS detector), applied gain in dB, hold countdown.
    this.power=new Float64Array(15)
    this.gainDb=new Float64Array(15)
    this.holds=new Float64Array(15)
    // RMS window per band: longer for low bands, so a bass wave's own ripple does not move the gain.
    this.rmsCoefficients=[.06,.03,.015,.01,.008].map(seconds=>1-Math.exp(-1/(sampleRate*seconds)))
    this.peaks=new Float64Array(5)
    this.left=new Float64Array(5)
    this.right=new Float64Array(5)
    this.limiterGain=1
    this.agcPower=0
    this.agcDb=0
    // AGC rides the song's level, not the beat: ~1.5 s RMS, down in ~1.5 s, up in ~4 s; below the gate it holds.
    this.agcDetect=1-Math.exp(-1/(sampleRate*1.5))
    this.agcFast=1-Math.exp(-1/(sampleRate*1.5))
    this.agcSlow=1-Math.exp(-1/(sampleRate*4))
    this.meterFrames=0
    this.port.onmessage=({data})=>{
      this.settings=data
      this.ceiling=dbToGain(data.ceiling)
      this.trim=dbToGain(data.output)
      this.drive=dbToGain(data.drive??0)
      this.bands=data.bands.map(band=>({makeup:dbToGain(band.gain),
        stages:band.stages.map(stage=>({...stage,index:['compressor','expander','limiter'].indexOf(stage.mode),
          attack:Math.exp(-1000/(sampleRate*Math.max(.1,stage.attack))),
          release:Math.exp(-1000/(sampleRate*Math.max(1,stage.release))),
          holdSamples:Math.round(sampleRate*(stage.hold??0)/1000)}))}))

    }
  }
  split(sample,state,bands){
    let previous=0
    for(let i=0;i<4;i++){
      state[i]+=(sample-state[i])*this.coefficients[i]
      bands[i]=state[i]-previous
      previous=state[i]
    }
    bands[4]=sample-previous
  }
  process(inputs,outputs){
    const input=inputs[0],output=outputs[0]
    if(!output.length)return true
    const left=input[0],right=input[1]||left
    for(let i=0;i<output[0].length;i++){
      let l=left?.[i]||0,r=right?.[i]||0
      const agc=this.settings?.agc
      if(agc?.enabled){
        this.agcPower+=((l*l+r*r)*.5-this.agcPower)*this.agcDetect
        const rms=10*Math.log10(Math.max(1e-12,this.agcPower))
        if(rms>=agc.gate){
          const desired=Math.max(-18,Math.min(agc.boost,agc.target-rms))
          this.agcDb+=(desired-this.agcDb)*(desired<this.agcDb?this.agcFast:this.agcSlow)
        }
        const gain=dbToGain(this.agcDb)
        l*=gain;r*=gain
      }
      if(!this.settings?.enabled){
        if(agc?.enabled){l*=this.trim;r*=this.trim}
        const gain=agc?.enabled?Math.min(1,this.ceiling/Math.max(1e-9,Math.abs(l),Math.abs(r))):1
        this.limiterGain=gain
        output[0][i]=l*gain
        if(output[1])output[1][i]=r*gain
        continue
      }
      this.split(l*this.drive,this.filters[0],this.left)
      this.split(r*this.drive,this.filters[1],this.right)
      let sumL=0,sumR=0
      for(let b=0;b<5;b++){
        const band=this.bands[b]
        const peak=Math.max(Math.abs(this.left[b]),Math.abs(this.right[b]))
        this.peaks[b]=Math.max(this.peaks[b],peak)
        // Compressor and expander react to the band's RMS, like SAM and broadcast processors; the limiter to
        // the peak. The gain reduction is smoothed once, in dB, with the stage's attack and release (and hold).
        const square=(this.left[b]*this.left[b]+this.right[b]*this.right[b])*.5
        let gainDb=0
        for(const stage of band.stages){
          const index=b*3+stage.index
          let levelDb
          if(stage.mode==='limiter')levelDb=gainToDb(peak)+gainDb
          else{
            this.power[index]+=(square-this.power[index])*this.rmsCoefficients[b]
            levelDb=10*Math.log10(Math.max(1e-12,this.power[index]))+gainDb
          }
          const delta=levelDb-stage.threshold
          let target=0
          if(stage.mode==='compressor')target=-Math.max(0,delta)*(1-1/stage.ratio)
          if(stage.mode==='expander')target=Math.max(-24,Math.min(0,delta)*(stage.ratio-1))
          if(stage.mode==='limiter')target=-Math.max(0,delta)
          target=Math.max(-60,target)
          const current=this.gainDb[index]
          if(target<current){
            this.holds[index]=stage.holdSamples
            this.gainDb[index]=target+(current-target)*stage.attack
          }else if(this.holds[index]>0)this.holds[index]--
          else this.gainDb[index]=target+(current-target)*stage.release
          gainDb+=this.gainDb[index]
        }
        let gain=dbToGain(gainDb)
        gain*=band.makeup
        sumL+=this.left[b]*gain
        sumR+=this.right[b]*gain
      }
      sumL*=this.trim
      sumR*=this.trim
      const target=Math.min(1,this.ceiling/Math.max(1e-9,Math.abs(sumL),Math.abs(sumR)))
      this.limiterGain=Math.min(target,this.limiterGain+(1-this.limiterGain)*.0002)
      output[0][i]=sumL*this.limiterGain
      if(output[1])output[1][i]=sumR*this.limiterGain
    }
    this.meterFrames+=output[0].length
    if(this.meterFrames>=sampleRate/15){
      this.port.postMessage({peaks:Array.from(this.peaks,gainToDb),reduction:-gainToDb(this.limiterGain),agcDb:this.settings?.agc?.enabled?this.agcDb:0})
      this.peaks.fill(0)
      this.meterFrames=0
    }
    return true
  }
}
registerProcessor('five-band-dynamics',FiveBandDynamics)
