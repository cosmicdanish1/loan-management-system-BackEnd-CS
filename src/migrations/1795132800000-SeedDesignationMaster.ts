import { MigrationInterface, QueryRunner } from 'typeorm';

// Designation Master becomes the real list behind the Designation box of Member Master (it used to be a fixed list typed
// into the screen, and the master itself was not connected to members). Every designation that the old fixed list had, and
// every designation a member already holds, is added to the master once (code = name, as members store the text). Nothing is
// changed or removed; a designation that is already in the master (any letter case) is left alone; running it twice adds nothing.
const FIXED_LIST: string[] = ["A./M.","A./ASST","T.A.","CHEMIST","A./MAN","A./MGR","A./T.A.","C.O","A.C.T.","A.C.T.A.","C.T.(P)","A.G.M.","A.M.","A.M.(BOE)","A.MGR","A.MGR.","A.SSTT.","A.T","A.TYP","A.TY.","ACO","ACJSA","ACT","ACT (BO)","ACT (T)","ACT-SB","ACT-S-3","ACT(T)","ACTT","ACTTA","ADD. CMO","AFSO","AG","AGM","AM","AMGR","ASST","ASST - MANAGER","ASST MGR","ASST MANAGER","ASST. MANAGER","ASST. NURSING","ASSTT","ASSTT MANAGER","ASSTT TEACHER","ASSTT. MANAGER","ASSTT. TYPIST","ASTT MGR","ATDDT","ATDTT","ATT","ATT.","ATTDD","ATTDT","ATTDIT","ATTSDT","AV.OPR/SR.TECH","BLASTER","BR.MGR","BURNER","C MAN","C MA","C OPR","EC R OPERATOR","C/ATTDT","C/A","C.M.","C.M OPR.","C.M. TECH","C.M.O","C.MAN","C.MAN M-TECH","C.MAN/M.TECH","C.MAN,SR.TECH","C.OPR.","C.R.OPERATOR","C.T.T.","CASTE","CASTER","CHARGE MAN","CHARGEMAN","CHEKAR","CHIF MEDIGAL OFFIC","HM","CHOUK","CHOWKIDAR","CHR","F MASTER OP","CLEARK","CLERK","CM","CM OPERATOR","CM OPRATOR","CM/SOPT","CMO","CO-ORD","COGGER","CORD","CONT.CO CC","D DE","DEPUTY MANAGER","DERING","DGM","DOOR FITTER","DP MGR.","DPR","DREBER","DRIVER","D/P","D.P.C.","D.P.R.","DY. MGR","E/HAND","ELE. FITTER","ELE./FITT.","ELEC","ELECT","ELECT.","ELECTRICIAN","EME OPR.","F MAN","F/MAN","F/A","FARRASH","FED","FIRE MAN","FIRE OFFICER","FITTER","FM-FED","FORMINST","FSOG MAN","G/MAN","GENERAL MANAGER","GM","GR.","H/A","H.A.","H.ATTDT","H.B.","H.E.Z.A.","H.MAN","H.S.K.","HA","HA NURSING","HATTDT","HELPER","HOSPITAL ATTDT","I TECH.","INSPECTOR","INST/TECH","INST. TECH","JE.MGR","JGR","JMT - LAB","JR.ASST","JR.MGR","JR.OPR","JR.PLANNER","JR.STAFF","JSN(T)","JSA","KHALASI","KHALSI","LAB ASSTT","LAB ATTD.","LAB TECH","LECTURER","LFM","LOCO OPR","L/MAN","L/FM","MAG.","MALI","MANAGER","MASTER OPR","MAZDOOR","MEDICAL TECHNOLO","ME","MESON","MGR","MINING MATE","MLO/OCI","MOCT","MOPR","MT","MTA","MTO","N/S","N.S.S","NURSE STAFF","NURSING ATTND","NURSING SISTER","O.A.","O.C.M","O.C.T","O.C.T.(T)","O.OPR.","OCT","OCT (T)","OPER.","OPERATO","OPR","OPR.","OPTV","P.A","P.ATTD","P.CHOW","P.G ASSTT","P/MARKAR","PECN","PEON","PHARM","PHARMACIST","PLANNER","PLANT ATTDT","PLUMBER","R ASSTT","RAIL/PROSE","RECORDER","RIGGER","RMI","ROOM BOY","S/A","S/ASST","S/ATTDT","S.C","S.K","S MANAGER","S OCT","S/TECH","SAPULAR","SCHOOL ATTDT","SEC.OFFICER","SEC INCH.","SECTION OFFICER","SEMPLER","SHIPPER","SMS II","SO","SOT","SPORTS COORDINATOR","SR A S","SR ASTT","SR LOCO OPR","SR MANAGER","SR OPR","SR TECH","STAFF NURSE","STORE KEEPAR","SUPERVISAR","SURVEYOR","SWEEPER","T MAN","T/MAN","T.O.T","T.O.T.","TTP","TECH","TECHNICIAN","TEACHER","TO","TT","R MAN","TURNER","V.A","V.OPERATOR","V/ATTDT","V/OPR","V.I.P","W/G","WAP","WELDER","WG","WGC","W./ATTDT"];

export class SeedDesignationMaster1795132800000 implements MigrationInterface {
    name = 'SeedDesignationMaster1795132800000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(
            `INSERT INTO designation_master (designationcode, designationname)
             SELECT v, v FROM (
                 SELECT DISTINCT btrim(x) AS v FROM unnest($1::text[]) AS x
                 UNION
                 SELECT DISTINCT btrim(desig) FROM member_master WHERE desig IS NOT NULL AND btrim(desig) <> ''
             ) s
             WHERE v <> '' AND length(v) <= 20
               AND NOT EXISTS (SELECT 1 FROM designation_master d WHERE upper(btrim(d.designationcode)) = upper(s.v) OR upper(btrim(d.designationname)) = upper(s.v))`,
            [FIXED_LIST],
        );
    }

    public async down(): Promise<void> {
        // not reversed: the designations are data the members use
    }
}
