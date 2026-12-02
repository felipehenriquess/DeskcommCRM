import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

/**
 * BOARD ESCONDE PESSOAL, LINHA FICA (spec 21, etapa 8 — critério 4, decisão 2).
 *
 * Negócio aberto de contato pessoal não é listado no board; a linha continua
 * no banco e volta ao desmarcar. Mensagem nova de marcado não abre negócio
 * (isso é a etapa 6, coberta em `contato-pessoal-entrada.test.ts`).
 *
 * ─── SABOTAGEM (prova no CI) ───────────────────────────────────────────────
 * - Trocar o filtro por `delete`: a volta vem vazia (critério 4 acusa — aqui,
 *   o caso "nenhum delete" cai porque o fonte passa a conter `delete`/`remove`
 *   no caminho dos leads).
 * - Tirar o filtro da leitura: o caso "board filtra" cai.
 * Linha para reverter: `app/api/v1/pipelines/[id]/board/route.ts`.
 */

const RAIZ = process.cwd();
const fonte = (...partes: string[]) => fs.readFileSync(path.join(RAIZ, ...partes), "utf8");
const semComentarios = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

const QUADRO = semComentarios(
  fonte("app", "api", "v1", "pipelines", "[id]", "board", "route.ts"),
);

describe("board do funil esconde pessoal sem apagar (critério 4)", () => {
  it("filtra os leads de contatos pessoais pela mesma primitiva da lista", () => {
    expect(QUADRO).toMatch(/idsDeContatosPessoais/);
    expect(QUADRO).toMatch(/pessoais\.length > 0/);
  });

  it("o filtro é do BANCO, e deixa passar o lead sem contato (OPS-203)", () => {
    // Desde o recorte por etapa (OPS-203) o board pagina por etapa: filtrar em
    // memória depois de ler faria o total e o offset contarem cards escondidos.
    // `NOT IN` descarta NULL em SQL, então o lead sem contato entra na disjunção.
    expect(QUADRO).toMatch(/contact_id\.is\.null,contact_id\.not\.in\./);
  });

  it("nenhum delete/remove no caminho dos leads (esconder não é apagar)", () => {
    expect(QUADRO).not.toMatch(/\.delete\(\)/);
    expect(QUADRO).not.toMatch(/\.remove\(/);
  });
});
