// 항해 배경을 화소마다 계산하는 셰이더. 하늘·바다·물속은 식으로 그리고, 배·고래·등대는 images/의 그림을 물결에 맞춰 얹는다.
// R 화소 크기 | T 시간 | M 장면(0 해 뜰 녘, 1 고래 바다, 2 달밤) | S 해·달의 가로 자리 | G 나아간 거리 | Q 배의 빠르기(0–1) | D 어둡게(0–1)
// P0·P1·P2 그림의 자리(가운데 x, 물에 닿는 y, 너비, 흔들림) | X0·X1 그림
export const OCEAN_VERTEX = "attribute vec2 p;void main(){gl_Position=vec4(p,0,1);}";

export const OCEAN_FRAGMENT = `precision highp float;
uniform vec2 R;uniform float T,M,S,G;uniform sampler2D X0,X1;uniform vec4 P0,P1,P2;uniform float Q,D;
// P: 중심 x, 물에 닿는 높이 y, 너비, (기울기 폭)
vec4 tex(sampler2D s,vec2 v){vec2 e=smoothstep(vec2(0.),vec2(.004),v)*smoothstep(vec2(0.),vec2(.004),1.-v);return texture2D(s,clamp(v,0.,1.))*e.x*e.y;}
vec4 vessel(vec2 u,vec4 P,float wl,sampler2D s){vec2 q=u-P.xy-vec2(0.,P.z*.012*sin(T*1.05));float a=P.w*(.020*sin(T*.9)+.012*sin(T*1.63+1.));q=mat2(cos(a),-sin(a),sin(a),cos(a))*q;return tex(s,q/P.z+vec2(.5,wl));}
float h(vec2 p){p=fract(p*vec2(123.34,345.45));p+=dot(p,p+34.345);return fract(p.x*p.y);}
float n(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(h(i),h(i+vec2(1,0)),f.x),mix(h(i+vec2(0,1)),h(i+1.),f.x),f.y);}
float fbm(vec2 p){float a=.5,s=0.;for(int i=0;i<5;i++){s+=a*n(p);p=mat2(1.6,1.2,-1.2,1.6)*p;a*=.5;}return s;}
vec3 L(){return normalize(vec3(S,M<.5?.095:.27,1.2));}
vec3 sky(vec3 d,float detail){
  float y=max(d.y,0.),s=max(dot(d,L()),0.);vec3 c;
  if(M<.5){
    c=mix(vec3(1.,.70,.42),vec3(.62,.62,.76),smoothstep(0.,.085,y));
    c=mix(c,vec3(.22,.43,.80),smoothstep(.05,.21,y));c=mix(c,vec3(.075,.22,.56),smoothstep(.18,.52,y));
    c+=vec3(1.,.42,.16)*pow(s,14.)*.26+vec3(1.,.62,.32)*pow(s,160.)*.42;
    if(detail>.5){
      vec2 q=d.xz/(y+.09);float f=fbm(q*vec2(.55,1.1)+vec2(T*.012,0.)),f2=fbm(q*vec2(.55,1.1)+vec2(T*.012-.12*clamp((q.x-S)*.8,-1.,1.),.10));
      float k=smoothstep(.48,.78,f)*smoothstep(.01,.09,y);float lit=clamp((f-f2)*3.+.5,0.,1.);
      c=mix(c,mix(vec3(.42,.47,.70),mix(vec3(1.,.86,.72),vec3(.78,.87,1.),smoothstep(.1,.4,y)),lit),k*.72);
      c+=vec3(1.,.93,.75)*(1.-smoothstep(.042,.046,length(d.xy/d.z-L().xy/L().z)))*1.4;}
  }else{
    c=mix(vec3(.20,.36,.62),vec3(.055,.125,.32),smoothstep(0.,.25,y));c=mix(c,vec3(.018,.045,.15),smoothstep(.2,.6,y));
    c+=vec3(.45,.6,.95)*pow(s,24.)*.24+vec3(.8,.88,1.)*pow(s,300.)*.4;
    if(detail>.5){
      vec2 g=d.xy/d.z*95.,id=floor(g);float r=h(id);vec2 o=fract(g)-.5-(vec2(h(id+7.),h(id+3.))-.5)*.6;
      c+=vec3(.85,.92,1.)*step(.90,r)*(1.-smoothstep(.0,.13,length(o)))*(.55+.45*sin(T*1.3+r*90.))*smoothstep(.03,.2,y)*(r-.88)*9.;
      float b=fbm(d.xy/d.z*3.+4.);c+=vec3(.16,.22,.42)*smoothstep(.42,.8,b)*(1.-smoothstep(.0,.34,abs(d.x*.55-d.y+.25)))*.9;
      vec2 q=d.xz/(y+.12);c=mix(c,vec3(.25,.36,.58),smoothstep(.5,.85,fbm(q*vec2(.4,1.)+T*.01))*smoothstep(.01,.1,y)*.45);
      vec2 mp=(d.xy/d.z-L().xy/L().z)*30.;float m=1.-smoothstep(1.35,1.40,length(mp));
      c=mix(c,vec3(1.,.97,.87)*(.82+.22*smoothstep(.3,.65,fbm(mp*1.6+3.))),m);}
  }return c;}
float wave(vec2 p,float far){float s=0.,a=.30,f=.42;vec2 d=vec2(.35,1.);
  for(int i=0;i<7;i++){float w=sin(dot(p,normalize(d))*f+T*(.55+.17*float(i))+n(p*f*.35+float(i)*9.)*3.2);s+=a*exp(w-1.);f*=1.78;a*=mix(.60,.46,far);d=mat2(.36,.93,-.93,.36)*d;}return s;}
vec3 sea(vec3 d){
  float t=min(2.1/max(-d.y,.0012),900.);vec2 p=d.xz*t+vec2(0.,G);float far=smoothstep(10.,140.,t);
  float e=.012+t*.0022,H=wave(p,far);vec2 g=vec2(wave(p+vec2(e,0.),far)-H,wave(p+vec2(0.,e),far)-H)/e;
  vec3 N=normalize(vec3(-g.x,1.,-g.y)*vec3(mix(.85,.30,far),1.,mix(.85,.30,far)));
  float F=.03+.97*pow(1.-max(dot(N,-d),0.),5.);F=min(F,.82);vec3 r=reflect(d,N);r.y=abs(r.y)+.015;r=normalize(r);
  vec3 deep=M<.5?vec3(.018,.135,.36):vec3(.008,.034,.11),sss=M<.5?vec3(.05,.43,.60):vec3(.03,.15,.30);
  vec3 c=mix(deep+sss*smoothstep(.28,.62,H)*(1.-far)*.62,sky(r,0.),F);
  float sp=max(dot(r,L()),0.);vec3 lc=M<.5?vec3(1.,.72,.36):vec3(.82,.90,1.);
  c+=lc*(pow(sp,420.)*(M<.5?1.9:2.2)+pow(sp,50.)*.24);
  float fm=smoothstep(.61,.74,H+.10*fbm(p*3.5))*(1.-far);c=mix(c,(M<.5?vec3(.90,.94,1.):vec3(.42,.55,.80)),fm*.42*smoothstep(.35,.7,fbm(p*7.)));
  return mix(c,sky(vec3(d.x,.004,d.z),0.),smoothstep(120.,900.,t)*.75);}
float WL(){return M<.5?.155:.185;}
vec3 boatSea(vec2 u,vec3 d,vec3 c){
  float s=2.1/-(P0.y+.06),zb=1.2*s;
  if(d.y<0.){float t=min(2.1/max(-d.y,.0012),900.);vec3 q=d*t;
    if(q.z<zb){vec2 p=q.xz+vec2(0.,G);float far=smoothstep(10.,140.,t),e=.02+t*.003,H=wave(p,far);vec2 g=vec2(wave(p+vec2(e,0.),far)-H,wave(p+vec2(0.,e),far)-H)/e;
      vec3 N=normalize(vec3(-g.x*.20,1.,-g.y*.30));vec3 r=reflect(d,N);r.y=max(r.y,.02);float k=max(zb-q.z,0.)/max(r.z,.05);
      vec2 v=vec2(q.x+r.x*k,r.y*k)/s;vec4 b=vessel(vec2(v.x,P0.y+v.y+.004),P0,WL(),X0);
      c=mix(c,b.rgb/max(b.a,.01)*(M<.5?.80:.72)+c*.12,b.a*(M<.5?.62:.70));
      vec2 w=(u-P0.xy)/P0.z;c*=1.-.45*exp(-dot(w*vec2(2.6,13.),w*vec2(2.6,13.)));
      if(M>1.5){vec3 l=vec3(P0.x+P0.z*.07,0.,1.2)*s;l.y=P0.z*.62*s;vec3 h=normalize(l-q),r2=reflect(d,normalize(vec3(-g.x*.6,1.,-g.y*.6)));r2.y=abs(r2.y);float a=max(dot(r2,h),0.);c+=vec3(1.,.60,.22)*(pow(a,60.)*.75+pow(a,8.)*.07);}
    }}
  vec4 b=vessel(u,P0,WL(),X0);vec2 w=(u-P0.xy)/P0.z;
  float lap=.0045*sin(w.x*34.+T*1.7)+.0035*sin(w.x*61.-T*2.3)+.012*w.x*w.x;float cutl=smoothstep(-.0015,.0025,w.y-lap);
  float hu=vessel(vec2(u.x,P0.y+.02*P0.z),P0,WL(),X0).a;
  c=mix(c,c*.35+b.rgb*(M<.5?vec3(.22,.42,.55):vec3(.12,.20,.34)),b.a*(1.-cutl)*.55);
  c=c*(1.-b.a*cutl)+b.rgb*cutl;
  float fo=n(vec2(w.x*42.+T*.7*(1.+Q*2.),w.y*150.-T*.4));float line=exp(-pow((w.y-lap+.004)*(150.-70.*Q),2.));
  c=mix(c,M<.5?vec3(.97,.98,1.):vec3(.62,.74,.98),hu*line*smoothstep(.22,.62,fo)*.85);
  float wake=smoothstep(.52,.72,fo)*exp(-pow((w.y+.030)*34.,2.))*exp(-pow(w.x*1.9,2.));c=mix(c,M<.5?vec3(.9,.95,1.):vec3(.5,.64,.95),wake*(.22+.4*Q));
  if(M>1.5){vec2 l=u-P0.xy-vec2(.078,.562)*P0.z;float a=length(l)/P0.z;c+=vec3(1.,.62,.24)*(exp(-a*7.)*.34+exp(-a*26.)*.40)*(.93+.07*sin(T*3.1)*sin(T*1.7));}
  return c;}
float caus(vec2 p){float s=0.;for(int i=0;i<3;i++){float k=float(i);p+=vec2(sin(p.y*1.7+T*.35+k),cos(p.x*1.5-T*.3+k*2.));s+=1./(.35+6.*abs(sin(p.x+k)*cos(p.y)));}return s/3.;}
vec3 under(vec2 u){
  float top=.29+.010*sin(u.x*7.+T*.8)+.006*sin(u.x*17.-T*1.2)+.004*n(vec2(u.x*20.,T));float dp=top-u.y;
  if(dp<0.){float y=-dp;vec3 c=mix(vec3(.52,.77,.95),vec3(.12,.40,.80),smoothstep(0.,.24,y));
    float f=fbm(vec2(u.x*3.+T*.012,y*8.));c=mix(c,vec3(.95,.98,1.),smoothstep(.5,.78,f)*.75);
    c=mix(c,vec3(.08,.42,.66),(1.-smoothstep(.0,.022,y))*.6);return c;}
  vec3 c=mix(vec3(.10,.60,.76),vec3(.035,.32,.64),smoothstep(0.,.32,dp));c=mix(c,vec3(.018,.12,.34),smoothstep(.22,.82,dp));
  vec2 o=vec2(S,1.0);float a=atan(u.x-o.x,o.y-u.y);
  float ray=n(vec2(a*15.+T*.07,T*.10))*n(vec2(a*37.-T*.10,3.+T*.06));ray+=.5*n(vec2(a*8.-T*.04,9.));
  c+=vec3(.38,.80,.88)*pow(ray,1.7)*exp(-dp*2.6)*.95;
  c+=vec3(.55,.95,1.)*min(caus(vec2(u.x*13./(dp*2.+.5),dp*42./(dp*2.+.4))),2.)*exp(-dp*13.)*.33;
  c+=vec3(.75,.97,1.)*(1.-smoothstep(.0,.007,dp))*.7;
  for(int i=0;i<3;i++){float k=float(i)+1.;vec2 q=u*(9.+k*8.)+vec2(sin(T*.1*k)*.6,-T*.09*k);vec2 id=floor(q);float r=h(id+k*17.);vec2 w=fract(q)-.5-(vec2(r,h(id+2.))-.5)*.6;
    c+=vec3(.65,.92,1.)*step(.80,r)*(1.-smoothstep(.0,.055,length(w)))*.38;}
  return c;}
vec4 whale(vec2 u,vec4 P,float ph){float dir=sign(P.z),w=abs(P.z);vec2 q=u-P.xy-vec2(.012*sin(T*.23+ph),.016*sin(T*.42+ph));q.x*=dir;q/=w;float tl=smoothstep(-.15,.5,q.x);q.y+=.050*tl*tl*sin(T*1.15+ph-q.x*3.2)+.008*sin(T*1.15+ph);float a=.05*sin(T*.42+ph+1.2);q=mat2(cos(a),-sin(a),sin(a),cos(a))*q;return tex(X0,vec2(q.x+.5,q.y*1350./780.+.5));}
vec3 life(vec2 u,vec3 c){
  // 멀리 지나가는 물고기 떼
  for(int i=0;i<16;i++){float k=float(i);vec2 o=vec2(P1.x-.05+.21*(h(vec2(k,2.))-.5)+.02*sin(T*.5+k),.045+.085*(h(vec2(k,5.))-.5)+.006*sin(T*.9+k*2.));vec2 q=(u-o)/(.012+.006*h(vec2(k,9.)));q.y+=.12*sin(q.x*3.-T*7.+k);float b=length(q*vec2(1.,2.5))-.8,tl=max(abs(q.y)-(q.x-.6)*.55,max(.6-q.x,q.x-1.35));c=mix(c,vec3(.03,.22,.44),(1.-smoothstep(-.06,.10,min(b,tl)))*.62);}
  vec4 b=whale(u,P1,2.4);float s=caus(u*17.+3.);vec3 w=b.rgb*(.94+.10*min(s,2.))+b.a*vec3(.01,.05,.07)*s;c=c*(1.-b.a)+mix(w,vec3(.05,.36,.62)*b.a,.27);
  b=whale(u,P0,0.);s=caus(u*11.);w=b.rgb*(.95+.10*min(s,2.))+b.a*vec3(.01,.05,.07)*s;c=c*(1.-b.a)+mix(w,vec3(.04,.30,.58)*b.a,.09);
  float top=.29+.010*sin(u.x*7.+T*.8)+.006*sin(u.x*17.-T*1.2);vec4 P=P2;P.y=.29+.010*sin(P.x*7.+T*.8)+.006*sin(P.x*17.-T*1.2);b=vessel(u,P,.122,X1);float under=1.-smoothstep(-.003,.002,u.y-top);c=c*(1.-b.a)+mix(b.rgb,b.rgb*vec3(.42,.80,.88)+b.a*vec3(.0,.10,.14),under*.85);
  c+=vec3(.75,.97,1.)*b.a*exp(-pow((u.y-top)*300.,2.))*.6;return c;}
void main(){vec2 u=(gl_FragCoord.xy-.5*R)/R.y;vec3 c;
  if(M>.5&&M<1.5)c=under(u);
  else{vec3 d=normalize(vec3(u.x,u.y+.06,1.2));c=d.y>0.?sky(d,1.):sea(d);
    c=mix(c,sky(normalize(vec3(d.x,.004,d.z)),0.),(1.-smoothstep(.0,.004,abs(d.y)))*.6);}
  if(M<.5){vec2 v=(u-vec2(P1.x,-.06))/P1.z+vec2(.5,.135);vec4 k=tex(X1,v);k*=smoothstep(-.0605,-.0585,u.y);vec3 hz=mix(vec3(.93,.62,.50),vec3(.52,.55,.76),.35);c=mix(c,mix(k.rgb/max(k.a,.01),hz,.26),k.a);
    if(u.y<-.06&&u.y>-.16){vec2 z=vec2(u.x+.004*sin(u.y*900.+T*2.)+.006*(n(vec2(u.x*40.,u.y*420.+T))-.5),-.06+(-.06-u.y)*1.5);vec4 m=tex(X1,(z-vec2(P1.x,-.06))/P1.z+vec2(.5,.135));c=mix(c,m.rgb/max(m.a,.01)*.55,m.a*.5*smoothstep(-.15,-.06,u.y));}}
  if(M<.5||M>1.5)c=boatSea(u,normalize(vec3(u.x,u.y+.06,1.2)),c);
  else c=life(u,c);
  float mid=(1.-smoothstep(.1,.62,abs(u.x)));c*=1.-mid*(M<.5?.20:.10);
  c*=1.-.22*dot(u,u)*.6;c*=1.-.32*D;c+=(h(gl_FragCoord.xy+fract(T))-.5)/160.;
  gl_FragColor=vec4(pow(clamp(c,0.,1.),vec3(.94)),1.);}`;
