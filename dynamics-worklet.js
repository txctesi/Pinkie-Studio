const crossovers=[120,500,2000,6500]
const dbToGain=db=>10**(db/20)
const gainToDb=gain=>20*Math.log10(Math.max(1e-9,gain))
class FiveBandDynamics extends AudioWorkletProcessor {
  constructor(){
    super()
    this.filters=[new Float64Array(4),new Float64Array(4)]
    this.coefficients=crossovers.map(f=>1-Math.exp(-2*Math.PI*f/sampleRate))
    this.envelopes=new Float64Array(15)
    this.gains=new Float64Array(15).fill(1)
    this.holds=new Float64Array(15)
    this.peaks=new Float64Array(5)
    this.left=new Float64Array(5)
    this.right=new Float64Array(5)
    this.limiterGain=1
    this.agcPower=0
    this.agcDb=0
    this.agcDetect=1-Math.exp(-1/(sampleRate*.18))
    this.agcFast=1-Math.exp(-1/(sampleRate*.12))
    this.agcSlow=1-Math.exp(-1/(sampleRate*.8))
    this.meterFrames=0
    this.port.onmessage=({data})=>{
      this.settings=data
      this.ceiling=dbToGain(data.ceiling)
      this.trim=dbToGain(data.output)
      this.drive=dbToGain(data.drive??0)
      this.bands=data.bands.map(band=>({makeup:dbToGain(band.gain),
        stages:band.stages.map(stage=>({...stage,index:['compressor','expander','limiter'].indexOf(stage.mode),
          attack:Math.exp(-1000/(sampleRate*stage.attack)),
          release:Math.exp(-1000/(sampleRate*stage.release)),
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
        const desired=rms<agc.gate?0:Math.max(-18,Math.min(agc.boost,agc.target-rms))
        this.agcDb+=(desired-this.agcDb)*(desired<this.agcDb?this.agcFast:this.agcSlow)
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
        let gain=1
        for(const stage of band.stages){
          const index=b*3+stage.index
          const level=peak*gain
          const coefficient=level>this.envelopes[index]?stage.attack:stage.release
          this.envelopes[index]=coefficient*this.envelopes[index]+(1-coefficient)*level
          const delta=gainToDb(this.envelopes[index])-stage.threshold
          let reduction=0
          if(stage.mode==='compressor')reduction=-Math.max(0,delta)*(1-1/stage.ratio)
          if(stage.mode==='expander')reduction=Math.min(0,delta)*(stage.ratio-1)
          if(stage.mode==='limiter')reduction=-Math.max(0,delta)
          const target=dbToGain(Math.max(-60,reduction))
          if(target<this.gains[index]){
            this.holds[index]=stage.holdSamples
            this.gains[index]=stage.attack*this.gains[index]+(1-stage.attack)*target
          }else if(this.holds[index]>0)this.holds[index]--
          else this.gains[index]=stage.release*this.gains[index]+(1-stage.release)*target
          gain*=this.gains[index]
        }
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
