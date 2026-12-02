import { describe, expect, it } from "vitest";

import { lerJanela } from "@/lib/kanban/janela-do-quadro";
import type { Stage } from "@/lib/kanban/types";

const etapas = [{ id: "e1" }, { id: "e2" }] as Stage[];
const q = (s: string) => new URLSearchParams(s);

describe("lerJanela — o que a leitura do quadro pede (OPS-203)", () => {
  it("sessão sem parâmetro: 50 por etapa", () => {
    expect(lerJanela(q(""), false, etapas)).toEqual({ tipo: "etapas", porEtapa: 50 });
  });

  it("⭐ token sem `per_stage`: funil inteiro (o contrato do integrador não muda em silêncio)", () => {
    expect(lerJanela(q(""), true, etapas)).toEqual({ tipo: "todos" });
    expect(lerJanela(q("per_stage=20"), true, etapas)).toEqual({ tipo: "etapas", porEtapa: 20 });
  });

  it("`per_stage=all` é o funil inteiro; número é limitado a 1..200; lixo cai no padrão", () => {
    expect(lerJanela(q("per_stage=all"), false, etapas)).toEqual({ tipo: "todos" });
    expect(lerJanela(q("per_stage=9999"), false, etapas)).toEqual({ tipo: "etapas", porEtapa: 200 });
    expect(lerJanela(q("per_stage=0"), false, etapas)).toEqual({ tipo: "etapas", porEtapa: 1 });
    expect(lerJanela(q("per_stage=x"), false, etapas)).toEqual({ tipo: "etapas", porEtapa: 50 });
  });

  it("carregar mais: etapa, offset e limit; etapa desconhecida é erro", () => {
    expect(lerJanela(q("stage_id=e2&offset=50&limit=30"), false, etapas)).toEqual({
      tipo: "etapa",
      stageId: "e2",
      offset: 50,
      limit: 30,
    });
    expect(lerJanela(q("stage_id=e2&offset=-5"), false, etapas)).toMatchObject({ offset: 0, limit: 50 });
    expect(lerJanela(q("stage_id=outra"), false, etapas).tipo).toBe("erro");
  });

  it("`lead_ids` descarta o que não é id seguro e limita a 20", () => {
    expect(lerJanela(q("lead_ids=a,b),c"), false, etapas)).toEqual({ tipo: "ids", ids: ["a", "c"] });
    const muitos = Array.from({ length: 30 }, (_, i) => `l${i}`).join(",");
    const j = lerJanela(q(`lead_ids=${muitos}`), false, etapas);
    expect(j.tipo === "ids" && j.ids).toHaveLength(20);
    expect(lerJanela(q("lead_ids=)("), false, etapas).tipo).toBe("erro");
  });
});
