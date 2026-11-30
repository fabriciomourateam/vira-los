# Uso do servidor pelo fmteam-gerador (reels dinâmicos FMTeam) — 30/11/2026

O motor de reels fica no repo fabriciomourateam/fmteam-gerador (reels/README.md e CONTEXTO-OPERACAO.md).
Ele depende destas rotas deste servidor (vira-los.fly.dev). NÃO remover nem mudar o formato sem avisar:
- GET /api/pexels?query=...&per_page=N&orientation=portrait  -> busca de fotos (o servidor tem a chave do Pexels).
- GET /api/carousel/proxy-image?url=<images.pexels.com...>    -> download da foto (a nuvem do Claude bloqueia images.pexels.com).
- POST /api/carousel/screenshots-pp (carrossel FMTeam, fmteam/gerar.py --rerender) e GET /output/<pasta>/...
Nada foi alterado no código do vira-los nesta sessão; os reels são montados no fmteam-gerador (Playwright + ffmpeg)
e agendados no mLabs (canal instagram_reels, com áudio do Instagram via audioConfigurations).
Estado em 30/11: robô John Hulk desligado, carrosséis diários do vira-los pausados, daily-content.yml (reel+story) disparado 6h35
pela tarefa trig_01UFeqgouiH7ziPbQ7iaNX7B.
