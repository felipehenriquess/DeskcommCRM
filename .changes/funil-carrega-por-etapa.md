---
impacto: capacidade_nova
secao: alterado
titulo: O funil abre mais rápido e não recarrega tudo a cada mudança de card
---
Em funis com milhares de negócios, o quadro agora carrega os 50 primeiros cards de cada etapa, com o total exato no cabeçalho da coluna, e o botão "Carregar mais" traz o resto de 50 em 50 — nenhum card some. A resposta inicial cai de vários megabytes para algumas dezenas de kilobytes. Quando um card muda (movido, editado, novo ou removido), só ele é atualizado na tela, sem reler o funil inteiro; a releitura completa fica como conferência a cada poucos minutos. Com um filtro ativo ou no Calendário, o quadro continua trazendo o funil inteiro, como antes. O valor somado de uma etapa com cards ainda não carregados aparece com "≥". Integrações com token seguem recebendo o funil inteiro, a menos que peçam `per_stage`.
