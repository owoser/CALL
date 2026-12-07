import Constant from "../temp/Constant";
import Area3 from "./Area3";
import { Pos3 } from "./Pos3";

export interface Complex {
    [x: string]: Structure
}

export interface Data {
    /** Legacy "player id" slot; older data files store a number, CALL writes a string. */
    pid: number | string,
    copy: Complex,
    undoList: Array<Complex>,
    redoList: Array<Complex>,
    saveList: Complex
}

export type StructureFormat = "sgpk" | "mcstructure";

export enum Type {
    MCSTRUCTURE = "mcstructure",
    SGPK = "sgpk"
}

type block_palette = {
    name: string;
    states: any;
    version: number;
}

export type NBT = {
    format_version: number;
    size: number[];
    structure: {
        block_indices: number[][];
    }
    entities: any[];
    palette: {
        default: {
            block_palette: block_palette[];
            block_position_data: any;
        }
    }
    structure_world_origin: number[];
}

export class Structure {
    public area: Area3;
    public name: string;
    public isPublic: boolean;
    public xSize: number;
    public zSize: number;
    /** Storage format on disk. Undefined on legacy entries (= mcstructure / auto-detect). */
    public format?: StructureFormat;

    constructor(area: Area3, name = system.getTimeStr(), isPublic = false, format?: StructureFormat) {
        this.area = Area3.fromArea3D(area);
        this.name = name;
        this.isPublic = isPublic;
        if (format != null) this.format = format;
        let lens = this.area.getLens();
        this.xSize = Math.ceil(lens[0] / Constant.STRUCTURE.MAX_LENGTH);
        this.zSize = Math.ceil(lens[2] / Constant.STRUCTURE.MAX_LENGTH);
    }

    public static fromStructure(st: Structure): Structure {
        return new Structure(st.area, st.name, st.isPublic, st.format);
    }

    public getAreas(): Array<Array<Area3>> {
        let areas = new Array();
        for (let i = 0; i < this.xSize; i++) {
            areas[i] = new Array(this.zSize);
        }
        let start = new Pos3();
        let end = new Pos3();
        let iz, ix;
        for (iz = 0; iz < this.zSize - 1; iz++) {
            start.z = this.area.start.z + iz * Constant.STRUCTURE.MAX_LENGTH;
            end.z = this.area.start.z + (iz + 1) * Constant.STRUCTURE.MAX_LENGTH - 1;
            for (ix = 0; ix < this.xSize - 1; ix++) {
                start.x = this.area.start.x + ix * Constant.STRUCTURE.MAX_LENGTH;
                end.x = this.area.start.x + (ix + 1) * Constant.STRUCTURE.MAX_LENGTH - 1;
                areas[ix][iz] = new Area3(new Pos3(start.x, this.area.start.y, start.z, this.area.start.dimid), new Pos3(end.x, this.area.end.y, end.z, this.area.start.dimid));
            }
            start.x = this.area.start.x + ix * Constant.STRUCTURE.MAX_LENGTH;
            end.x = this.area.end.x;
            areas[ix][iz] = new Area3(new Pos3(start.x, this.area.start.y, start.z, this.area.start.dimid), new Pos3(end.x, this.area.end.y, end.z, this.area.start.dimid));
        }
        //iz == this.zSize - 1
        start.z = this.area.start.z + iz * Constant.STRUCTURE.MAX_LENGTH;
        end.z = this.area.end.z;
        for (ix = 0; ix < this.xSize - 1; ix++) {
            start.x = this.area.start.x + ix * Constant.STRUCTURE.MAX_LENGTH;
            end.x = this.area.start.x + (ix + 1) * Constant.STRUCTURE.MAX_LENGTH - 1;
            areas[ix][iz] = new Area3(new Pos3(start.x, this.area.start.y, start.z, this.area.start.dimid), new Pos3(end.x, this.area.end.y, end.z, this.area.start.dimid));
        }
        //last
        start.x = this.area.start.x + ix * Constant.STRUCTURE.MAX_LENGTH;
        end.x = this.area.end.x;
        end.z = this.area.end.z;
        areas[ix][iz] = new Area3(new Pos3(start.x, this.area.start.y, start.z, this.area.start.dimid), new Pos3(end.x, this.area.end.y, end.z, this.area.start.dimid));
        areas[this.xSize - 1][this.zSize - 1] = areas[ix][iz]
        
        return areas;
    }
};