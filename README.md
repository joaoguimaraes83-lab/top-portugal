# Top Portugal

Addon de catálogo Stremio/Nuvio/Arvio com listas **Top 50 filmes** e
**Top 50 séries** de cada serviço de streaming em Portugal: Netflix, Disney+,
Apple TV+, Hulu, HBO Max, Prime Video, Paramount+ e SkyShowtime.

Os dados vêm do TMDB (watch providers, região PT apenas), ordenados por
popularidade, com títulos e descrições em português de Portugal. Cache de
12 horas: as listas atualizam sozinhas.

Cada catálogo traz o ícone pequeno do serviço em `/icon/<serviço>.png`
(ex.: `/icon/netflix.png`, `/icon/disney.png`), recortado dos mosaicos dos
Serviços. O nome do catálogo inclui o serviço, ex.:
`Netflix - Top 50 Filmes Portugal`, `Disney+ - Top 50 Séries Portugal`.

Variável obrigatória no alojamento: `TMDB_API_KEY` (chave gratuita do TMDB,
só no painel do Render, nunca em ficheiros nem no chat). Sem ela, os
catálogos abrem vazios. Com ela, os itens são mapeados para IDs IMDb
(`tt...`), para os addons de fontes e legendas encontrarem o filme/série.

Nota: Hulu e Paramount+ não operam diretamente em Portugal, por isso as
listas deles podem vir vazias ou curtas na região PT. A SkyShowtime é quem
traz o conteúdo Paramount em Portugal.

Instalar: colar o URL `/manifest.json` nos Addons do Nuvio/Arvio/Stremio.
As listas aparecem por baixo dos mosaicos, na página inicial.
