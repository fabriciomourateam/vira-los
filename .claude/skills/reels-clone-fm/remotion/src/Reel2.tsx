import {AbsoluteFill, Audio, OffthreadVideo, staticFile, useCurrentFrame, useVideoConfig} from 'remotion';
import '@fontsource/inter/800-italic.css';
import '@fontsource/playfair-display/400.css';
import '@fontsource/montserrat/800.css';
import plano from './data/plano.json';
import words from './data/words.json';
import config from './data/config.json';

type Plano = {fala: string; headline: string; estilo: 'sans' | 'serif' | 'cta'; de: number; ate: number; punch: boolean; sub?: string};
// config.cobrir: trechos em que o rosto sai de cena (ex.: boca exagerada do avatar) e entra um cartão de texto
type Cobrir = {de: number; ate: number; texto: string};
const CFG = config as {video: string; audioSeparado: boolean; audio: string; duracaoS: number; legenda?: 'bold' | 'serif'; cobrir?: Cobrir[]};
const P = plano as Plano[];
const W = words as {w: string; s: number; e: number}[];
const shadow = '0 3px 0 #000, 0 0 12px rgba(0,0,0,.85)';
const emoji = '"Noto Color Emoji","Apple Color Emoji","Segoe UI Emoji"';
const CTA_SUB = 'que eu te mando como funciona';

export const Reel2 = () => {
  const f = useCurrentFrame();
  const {fps} = useVideoConfig();
  const t = f / fps;
  let idx = 0;
  for (let i = 0; i < P.length; i++) if (t >= P[i].de - 1e-6) idx = i;
  const p = P[idx];

  // legenda karaokê seco
  let cur: string | null = null;
  for (let i = 0; i < W.length; i++) {
    if (t < W[i].s) break;
    const next = W[i + 1];
    const gap = next ? next.s - W[i].e : Infinity;
    const until = next && gap <= 0.6 ? next.s : W[i].e;
    cur = t < until ? W[i].w : null;
  }

  const capa = (CFG.cobrir || []).find((c) => t >= c.de && t < c.ate);
  const head: React.CSSProperties = {
    position: 'absolute', top: '9%', left: '6%', width: '88%', textAlign: 'center', color: '#fff',
    textShadow: shadow, WebkitTextStroke: '2px #000', paintOrder: 'stroke fill', lineHeight: 1.12,
  };
  const sans: React.CSSProperties = {fontFamily: `Inter, ${emoji}`, fontWeight: 800, fontStyle: 'italic'};

  return (
    <AbsoluteFill style={{background: '#000'}}>
      <AbsoluteFill style={{transform: `scale(${p.punch ? 1.12 : 1})`, transformOrigin: '50% 40%'}}>
        <OffthreadVideo src={staticFile(CFG.video)} muted={CFG.audioSeparado} style={{width: '100%', height: '100%', objectFit: 'cover'}} />
      </AbsoluteFill>
      {config.audioSeparado && <Audio src={staticFile(config.audio)} />}
      <div style={head}>
        {p.estilo === 'serif' ? (
          <div style={{fontFamily: 'Playfair Display', fontWeight: 400, fontStyle: 'normal', fontSize: 96}}>{p.headline}</div>
        ) : p.estilo === 'cta' ? (
          <>
            <div style={{...sans, fontSize: 120}}>{p.headline}</div>
            <div style={{...sans, fontSize: 44, marginTop: 14}}>{p.sub ?? CTA_SUB}</div>
          </>
        ) : (
          <div style={{...sans, fontSize: 84}}>{p.headline}</div>
        )}
      </div>
      {cur && (CFG.legenda === 'serif' ? (
        <div style={{position: 'absolute', top: 1590, left: 0, width: '100%', textAlign: 'center', color: '#fff', fontFamily: 'Playfair Display', fontWeight: 400, fontSize: 64, textShadow: '0 2px 8px rgba(0,0,0,.9)'}}>{cur.toLowerCase()}</div>
      ) : (
        // PADRÃO (23/11): Montserrat ExtraBold, maiúscula, contorno preto — leitura fácil no celular
        <div style={{position: 'absolute', top: 1540, left: '5%', width: '90%', textAlign: 'center', color: '#fff', fontFamily: 'Montserrat', fontWeight: 800, fontSize: 82, letterSpacing: 1,
          textTransform: 'uppercase', WebkitTextStroke: '6px #000', paintOrder: 'stroke fill', textShadow: '0 4px 14px rgba(0,0,0,.7)'}}>{cur.replace(/[.,!?;:]+$/, '')}</div>
      ))}
      {capa && (
        <AbsoluteFill style={{background: '#0d0d0d', justifyContent: 'center', alignItems: 'center', padding: '0 8%'}}>
          <div style={{...sans, fontSize: 112, color: '#fff', textAlign: 'center', lineHeight: 1.1}}>{capa.texto}</div>
        </AbsoluteFill>
      )}
    </AbsoluteFill>
  );
};
