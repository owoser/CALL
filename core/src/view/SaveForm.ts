import Config from "../common/Config";
import Players from "../user/Players";
import AreaOperation from "../structure/AreaOperation";
import StrFactory from "../util/StrFactory";
import Tr from "../util/Translator";
import Form from "./Form";
import Menu from "./Menu";

const FORMAT_OPTIONS = ["sgpk", "mcstructure"] as const;

export default class SaveForm extends Form {
    constructor(form: Form) {
        super(form.caPlayer);
        return this;
    }

    public override sendForm(opts: Array<number>) {
        try {
            AreaOperation.hasArea(this.caPlayer);
        }
        catch (e) {
            this.player.sendText(StrFactory.cmdErr(Tr._(this.player.langCode, "dynamic.SaveForm.sendForm.s0")));
            return;
        }

        const lang = this.player.langCode;
        const configured = String(Config.get(Config.GLOBAL, "defaultSaveFormat", "sgpk") ?? "sgpk").toLowerCase();
        const defaultIdx = configured === "mcstructure" ? 1 : 0;
        const labels = [
            Tr._(lang, "dynamic.SaveForm.sendForm.formatSgpk"),
            Tr._(lang, "dynamic.SaveForm.sendForm.formatMcstructure"),
        ];

        let form = mc.newCustomForm()
            .setTitle(Tr._(lang, "dynamic.SaveForm.sendForm.s1"))
            .addInput(Tr._(lang, "dynamic.SaveForm.sendForm.s2"), Tr._(lang, "dynamic.SaveForm.sendForm.s3"))
            .addDropdown(Tr._(lang, "dynamic.SaveForm.sendForm.formatLabel"), labels, defaultIdx)
            .addLabel(Tr._(lang, "dynamic.SaveForm.sendForm.formatNotes"));

        this.player.sendForm(form, (pl, data) => {
            if (data == null) {
                new Menu(this.caPlayer).sendForm();
                return;
            }
            const rawName = String(data[0] ?? "").trim().replace(/"/g, "");
            const fmtIdx = typeof data[1] === "number" ? data[1] : defaultIdx;
            const format = FORMAT_OPTIONS[fmtIdx] ?? "sgpk";
            Players.silenceCmd(this.caPlayer, `call save "${rawName}" ${format}`);
        });
    }
}
