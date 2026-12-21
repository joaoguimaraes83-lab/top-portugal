# Top Portugal

Addon de catálogo Stremio/Nuvio/Arvio com listas **filmes** e
**séries** de cada serviço de streaming em Portugal: Netflix, Disney+,
Apple TV+, HBO Max, Prime Video, SkyShowtime, Filmin, MUBI, Crunchyroll,
Pluto TV, Curiosity Stream e Rakuten TV. Os restantes servicos com
presenca em Portugal sao descobertos automaticamente no TMDB em cada
arranque (lojas de aluguer/compra e canais duplicados ficam de fora).

Os dados vêm do TMDB (watch providers, região PT apenas), ordenados por
popularidade, com títulos e descrições em português de Portugal. Cache de
12 horas: as listas atualizam sozinhas.

Cada catálogo traz o ícone pequeno do serviço em `/icon/<serviço>.png`
(ex.: `/icon/netflix.png`, `/icon/disney.png`), recortado dos mosaicos dos
Serviços. O nome do catálogo inclui o serviço, ex.:
`Netflix Filmes Portugal`, `Disney+ Séries Portugal`.

Variável obrigatória no alojamento: `TMDB_API_KEY` (chave gratuita do TMDB,
só no painel do Render, nunca em ficheiros nem no chat). Sem ela, os
catálogos abrem vazios. Com ela, os itens são mapeados para IDs IMDb
(`tt...`), para os addons de fontes e legendas encontrarem o filme/série.

Nota: Hulu e Paramount+ sairam por nao operarem diretamente em Portugal;
o conteudo deles chega via Disney+ e SkyShowtime.

Instalar: colar o URL `/manifest.json` nos Addons do Nuvio/Arvio/Stremio.
As listas aparecem por baixo dos mosaicos, na página inicial.
