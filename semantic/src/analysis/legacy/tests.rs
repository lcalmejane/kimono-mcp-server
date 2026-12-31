use super::super::{analyze, rules, Document, FileAnalysis};
use super::*;

/// `kind Qualified.name start-end` of each symbol, in file order.
fn outline(path: &str, content: &str) -> Vec<String> {
    super::super::legacy_symbols(path, content)
        .unwrap_or_else(|| panic!("{path} is not read by line rules"))
        .iter()
        .map(|symbol| format!("{} {} {}-{}", symbol.kind, symbol.qualified(), symbol.range.start, symbol.range.end))
        .collect()
}

fn analysed(files: &[(&str, &str)]) -> Vec<FileAnalysis> {
    let documents: Vec<Document> = files.iter().map(|(path, content)| Document { path, content }).collect();
    analyze(&documents, None, &[]).analyses
}

/// `line kind target [from]` of each reference of `path`; `?` marks a weak one.
fn references_of(files: &[(&str, &str)], path: &str) -> Vec<String> {
    let mut lines: Vec<(usize, String)> = analysed(files)
        .into_iter()
        .find(|file| file.path == path)
        .unwrap()
        .references
        .iter()
        .map(|reference| {
            let weak = if reference.weak { "?" } else { "" };
            let from = reference.from.as_ref().map_or(String::new(), |from| format!(" [{from}]"));
            (reference.line, format!("{} {}{weak} {}{from}", reference.line, reference.kind, reference.to[0]))
        })
        .collect();
    lines.sort();
    lines.into_iter().map(|(_, line)| line).collect()
}

const COBOL: &str = "\
000100 IDENTIFICATION DIVISION.                                         PAYROLL
000200 PROGRAM-ID. PAYROLL.                                             PAYROLL
000300 DATA DIVISION.                                                   PAYROLL
000400 WORKING-STORAGE SECTION.                                         PAYROLL
000500 01  WS-TOTAL            PIC 9(7)V99 COMP-3.                      PAYROLL
000600     COPY EMPREC.                                                 PAYROLL
000700*    CALL 'OLDPGM' WAS HERE                                       PAYROLL
000800 PROCEDURE DIVISION.                                              PAYROLL
000900 MAIN-LOGIC SECTION.                                              PAYROLL
001000 0000-START.                                                      PAYROLL
001100     PERFORM 1000-READ THRU 1000-EXIT.                            PAYROLL
001200     CALL 'TAXCALC' USING WS-TOTAL.                               PAYROLL
001300     EXEC CICS SEND MAP('PAYMAP') MAPSET('PAYSET') END-EXEC.      PAYROLL
001400     GOBACK.                                                      PAYROLL
001500 1000-READ.                                                       PAYROLL
001600     DISPLAY 'CALL ''NOTHING'' HERE'.                             PAYROLL
001700 1000-EXIT.                                                       PAYROLL
001800     EXIT.                                                        PAYROLL
";
const PLI: &str = "\
 /* TAX: CALL NOBODY; */
 TAXCALC: PROCEDURE(TOTAL) OPTIONS(MAIN);
   DCL 1 RATES,
         2 LOW FIXED DEC(5,2);
   %INCLUDE TAXTAB;
   CALL ROUND_UP(TOTAL);
   ROUND_UP: PROC(AMOUNT);
     DO I = 1 TO 3;
     END;
     CALL PAYROLL;
   END ROUND_UP;
 END TAXCALC;
";
const JCL: &str = "\
//PAYJOB   JOB (ACCT),'PAY',CLASS=A
//* EXEC PGM=GHOST
//         INCLUDE MEMBER=STDLIBS
//STEP010  EXEC PGM=PAYROLL,REGION=0M
//SYSOUT   DD SYSOUT=*
//STEP020  EXEC TAXPROC
//STEP030  EXEC PGM=IKJEFT01
//SYSTSIN  DD *
  RUN PROGRAM(TAXCALC) PLAN(TAXPLAN)
/*
";

#[test]
fn reads_cobol_with_and_without_its_margins() {
    assert_eq!(outline("PAYROLL.cbl", COBOL), [
        "module PAYROLL 2-18",
        "section PAYROLL.WORKING-STORAGE 4-6",
        "struct PAYROLL.WORKING-STORAGE.WS-TOTAL 5-6",
        "section PAYROLL.MAIN-LOGIC 9-18",
        "function PAYROLL.MAIN-LOGIC.0000-START 10-14",
        "function PAYROLL.MAIN-LOGIC.1000-READ 15-16",
        "function PAYROLL.MAIN-LOGIC.1000-EXIT 17-18",
    ]);
    let free = "program-id. hello.\nprocedure division.\nmain-para.\n    display 'x'. *> perform ghost\n    perform other-para.\n    stop run.\nother-para.\n    exit.\nend program hello.\n";
    assert_eq!(outline("hello.cob", free), [
        "module hello 1-9", "function hello.main-para 3-6", "function hello.other-para 7-9",
    ]);
    // A copybook has no program.
    assert_eq!(outline("EMPREC.cpy", "       01  EMP-REC.\n           05  EMP-ID   PIC 9(5).\n"), ["struct EMP-REC 1-2"]);
}

#[test]
fn follows_a_job_into_its_programs_across_languages() {
    let files = [
        ("jcl/PAYJOB.jcl", JCL),
        ("jcl/TAXPROC.prc", "//TAXPROC  PROC\n//S1       EXEC PGM=TAXCALC\n//         PEND\n"),
        ("cobol/PAYROLL.cbl", COBOL),
        ("copy/EMPREC.cpy", "       01  EMP-REC.\n"),
        ("pli/TAXCALC.pli", PLI),
        ("maps/PAYSET.bms", "PAYSET   DFHMSD TYPE=MAP,MODE=INOUT\nPAYMAP   DFHMDI SIZE=(24,80)\nNAME     DFHMDF POS=(1,1)\n"),
    ];
    assert_eq!(references_of(&files, "jcl/PAYJOB.jcl"), [
        "3 include? jcl/STDLIBS.jcl",
        "4 call cobol/PAYROLL.cbl#PAYROLL [PAYJOB.STEP010]",
        "6 call jcl/TAXPROC.prc#TAXPROC [PAYJOB.STEP020]",
        "9 call pli/TAXCALC.pli#TAXCALC [PAYJOB.STEP030]",
    ]);
    assert_eq!(references_of(&files, "jcl/TAXPROC.prc"), ["2 call pli/TAXCALC.pli#TAXCALC [TAXPROC.S1]"]);
    assert_eq!(references_of(&files, "cobol/PAYROLL.cbl"), [
        "6 include copy/EMPREC.cpy",
        "11 call cobol/PAYROLL.cbl#PAYROLL.MAIN-LOGIC.1000-EXIT [PAYROLL.MAIN-LOGIC.0000-START]",
        "11 call cobol/PAYROLL.cbl#PAYROLL.MAIN-LOGIC.1000-READ [PAYROLL.MAIN-LOGIC.0000-START]",
        "12 call pli/TAXCALC.pli#TAXCALC [PAYROLL.MAIN-LOGIC.0000-START]",
        "13 import maps/PAYSET.bms",
    ]);
    assert_eq!(references_of(&files, "pli/TAXCALC.pli"), [
        "5 include? pli/TAXTAB.inc",
        "6 call pli/TAXCALC.pli#TAXCALC.ROUND_UP [TAXCALC]",
        "10 call cobol/PAYROLL.cbl#PAYROLL [TAXCALC.ROUND_UP]",
    ]);
    assert_eq!(outline("PAYJOB.jcl", JCL), [
        "module PAYJOB 1-10", "section PAYJOB.STEP010 4-5", "section PAYJOB.STEP020 6-6", "section PAYJOB.STEP030 7-10",
    ]);
    assert_eq!(outline("TAXCALC.pli", PLI), [
        "module TAXCALC 2-12", "struct TAXCALC.RATES 3-4", "function TAXCALC.ROUND_UP 7-11",
    ]);
    assert_eq!(outline("PAYSET.bms", files[5].1), ["module PAYSET 1-3", "struct PAYSET.PAYMAP 2-3"]);
}

#[test]
fn never_takes_a_job_for_the_program_of_the_same_name() {
    let job = "//PAYROLL  JOB (ACCT)\n//P1       PROC\n//S1       EXEC PGM=SORT\n//         PEND\n//STEP010  EXEC PGM=PAYROLL\n//STEP020  EXEC P1\n";
    assert_eq!(references_of(&[("PAYROLL.jcl", job), ("PAYROLL.cbl", COBOL)], "PAYROLL.jcl"), [
        "5 call PAYROLL.cbl#PAYROLL [PAYROLL.STEP010]", "6 call PAYROLL.jcl#PAYROLL.P1 [PAYROLL.STEP020]",
    ]);
    assert_eq!(references_of(&[("PAYROLL.jcl", job)], "PAYROLL.jcl"), ["6 call PAYROLL.jcl#PAYROLL.P1 [PAYROLL.STEP020]"]);
}

#[test]
fn reads_fixed_and_free_rpg_with_cl_and_dds() {
    let fixed = "\
     H DFTACTGRP(*NO)
     FCUSTMAST  IF   E           K DISK
      /COPY QRPGLESRC,ORDERPR
     D Total           S              9P 2
     D OrderDs         DS
     D  Id                            7P 0
      * EXSR GHOST
     C                   EXSR      LoadCust
     C                   CALL      'TAXCALC'
     C                   EVAL      *INLR = *ON
     C     LoadCust      BEGSR
     C                   CALLP     PostOrder(Id)
     C                   ENDSR
     P RoundUp         B                   EXPORT
     P                 E
";
    let free = "\
**FREE
dcl-pr LogIt extpgm('LOGPGM');
end-pr;
dcl-proc PostOrder export;
  dcl-pi *n;
  end-pi;
  RoundUp(1); // LogGhost()
  exsr done;
  begsr done;
  endsr;
end-proc;
";
    let cl = "/* CALL PGM(GHOST) */\n             PGM        PARM(&DATE)\n             DCLF       FILE(CUSTMAST)\n             CALL       PGM(*LIBL/ORDERS) PARM(&DATE)\n             ENDPGM\n";
    let dds = "     A                                      UNIQUE\n     A          R CUSTREC\n     A            CUSTID         7P 0\n     A          K CUSTID\n";
    let files = [
        ("qrpglesrc/ORDERS.rpgle", fixed), ("qrpglesrc/ORDERPR.rpgle", free),
        ("qclsrc/RUNORD.clle", cl), ("qddssrc/CUSTMAST.pf", dds),
    ];
    assert_eq!(outline(files[0].0, fixed), [
        "module ORDERS 1-15", "struct ORDERS.OrderDs 5-6", "function ORDERS.LoadCust 11-13", "function ORDERS.RoundUp 14-15",
    ]);
    assert_eq!(outline(files[1].0, free), [
        "module ORDERPR 1-11", "function ORDERPR.PostOrder 4-11", "function ORDERPR.PostOrder.done 9-10",
    ]);
    assert_eq!(outline(files[3].0, dds), ["struct CUSTREC 2-4"]);
    assert_eq!(references_of(&files, files[0].0), [
        "2 import qddssrc/CUSTMAST.pf",
        "3 include qrpglesrc/ORDERPR.rpgle",
        "8 call qrpglesrc/ORDERS.rpgle#ORDERS.LoadCust [ORDERS]",
        "12 call qrpglesrc/ORDERPR.rpgle#ORDERPR.PostOrder [ORDERS.LoadCust]",
    ]);
    assert_eq!(references_of(&files, files[1].0), [
        "7 call qrpglesrc/ORDERS.rpgle#ORDERS.RoundUp [ORDERPR.PostOrder]",
        "8 call qrpglesrc/ORDERPR.rpgle#ORDERPR.PostOrder.done [ORDERPR.PostOrder]",
    ]);
    assert_eq!(references_of(&files, files[2].0), [
        "3 import qddssrc/CUSTMAST.pf", "4 call qrpglesrc/ORDERS.rpgle#ORDERS [RUNORD]",
    ]);
}

#[test]
fn reads_natural_with_its_line_numbers() {
    let program = "\
0010 * PERFORM GHOST
0020 DEFINE DATA LOCAL USING EMPLDA
0030 LOCAL
0040 1 EMP VIEW OF EMPLOYEES
0050   2 NAME (A20)
0060 END-DEFINE
0070 PERFORM #SHOW
0080 CALLNAT 'CALCNET' NAME /* CALLNAT 'NOBODY'
0090 INCLUDE STDHEAD
0100 DEFINE SUBROUTINE #SHOW
0110   WRITE NAME
0120 END-SUBROUTINE
0130 END
";
    let files = [
        ("nat/EMPLIST.nsp", program), ("nat/CALCNET.nsn", "DEFINE DATA PARAMETER\n1 #N (A20)\nEND-DEFINE\nEND\n"),
        ("nat/EMPLDA.nsl", "DEFINE DATA LOCAL\n1 #A (N5)\nEND-DEFINE\n"),
    ];
    assert_eq!(outline(files[0].0, program), [
        "module EMPLIST 1-13", "struct EMPLIST.EMP 4-6", "function EMPLIST.#SHOW 10-12",
    ]);
    assert_eq!(references_of(&files, files[0].0), [
        "2 import nat/EMPLDA.nsl",
        "4 import? nat/EMPLOYEES.nsd",
        "7 call nat/EMPLIST.nsp#EMPLIST.#SHOW [EMPLIST]",
        "8 call nat/CALCNET.nsn#CALCNET [EMPLIST]",
        "9 include? nat/STDHEAD.nsc",
    ]);
}

#[test]
fn reads_sas_steps_and_macros() {
    let report = "\
* %ghost; a note
  on two lines;
%include 'macros/tools.sas';
%macro report(year);
  data work.sales; set raw.sales; run;
  proc sort data=work.sales; by region; run;
%mend report;
proc print data=work.sales;
run;
%report(2024)
%clean;
";
    let files = [("report.sas", report), ("macros/tools.sas", "%macro clean;\n  proc delete data=work.sales; run;\n%mend;\n")];
    assert_eq!(outline("report.sas", report), [
        "macro report 4-7", "section report.data work.sales 5-5", "section report.proc sort 6-6", "section proc print 8-9",
    ]);
    assert_eq!(references_of(&files, "report.sas"), [
        "3 include macros/tools.sas", "10 call report.sas#report", "11 call macros/tools.sas#clean",
    ]);
}

#[test]
fn reads_the_4gl_families() {
    let informix = "GLOBALS \"globals.4gl\"\nMAIN\n  CALL show_order(1) # CALL ghost()\n  OPEN FORM f FROM \"order\"\nEND MAIN\n\nFUNCTION show_order(id)\n  DEFINE id INTEGER\nEND FUNCTION\n";
    let informix_files = [("main.4gl", informix), ("globals.4gl", "GLOBALS\nEND GLOBALS\n"), ("order.per", "DATABASE formonly\nSCREEN\n{\n[f1]\n}\nEND\n")];
    assert_eq!(outline("main.4gl", informix), ["function MAIN 2-5", "function show_order 7-9"]);
    assert_eq!(references_of(&informix_files, "main.4gl"), [
        "1 include globals.4gl", "3 call main.4gl#show_order [MAIN]", "4 import order.per",
    ]);
    let progress = "\
{lib/shared.i}
FUNCTION net RETURNS DECIMAL (gross AS DECIMAL) FORWARD.
RUN lib/tax.p (INPUT 1).
RUN showit.
PROCEDURE showit:
  DISPLAY net(10). /* RUN ghost.p. */
END PROCEDURE.
FUNCTION net RETURNS DECIMAL (gross AS DECIMAL):
  RETURN gross.
END FUNCTION.
";
    let files = [("pay.p", progress), ("lib/tax.p", "MESSAGE 1.\n"), ("lib/shared.i", "DEFINE VARIABLE x AS INTEGER.\n")];
    assert_eq!(outline("pay.p", progress), ["module pay 1-10", "function pay.showit 5-7", "function pay.net 8-10"]);
    assert_eq!(references_of(&files, "pay.p"), [
        "1 include lib/shared.i", "3 call lib/tax.p#tax [pay]", "4 call pay.p#pay.showit [pay]", "6 call pay.p#pay.net [pay.showit]",
    ]);
    let class = "USING lib.Base.\nCLASS app.Order INHERITS Base:\n  CONSTRUCTOR PUBLIC Order():\n  END CONSTRUCTOR.\n  METHOD PUBLIC VOID Save(INPUT id AS INTEGER):\n  END METHOD.\nEND CLASS.\n";
    assert_eq!(outline("app/Order.cls", class), [
        "module Order 1-7", "class Order.app.Order 2-7", "constructor Order.app.Order.Order 3-4", "method Order.app.Order.Save 5-6",
    ]);
}

#[test]
fn reads_assembler_rexx_ims_and_easytrieve() {
    let asm = "\
* CALL GHOST
         MACRO
&LAB     SAVEALL
         MEND
PAYIO    CSECT
         SAVEALL
         BAL   R14,READREC
         CALL  TAXCALC,(R1)
READREC  DS    0H
         BR    R14
WORK     DSECT
PAYIO    CSECT
         END
";
    let files = [("PAYIO.asm", asm), ("TAXCALC.pli", PLI)];
    assert_eq!(outline("PAYIO.asm", asm), [
        "macro SAVEALL 2-4", "module PAYIO 5-13", "function PAYIO.READREC 9-10", "struct PAYIO.WORK 11-11",
    ]);
    assert_eq!(references_of(&files, "PAYIO.asm"), [
        "6 call PAYIO.asm#SAVEALL [PAYIO]", "7 call PAYIO.asm#PAYIO.READREC [PAYIO]", "8 call TAXCALC.pli#TAXCALC [PAYIO]",
    ]);
    let rexx = "/* REXX: call ghost */\nsay total(3)\ncall taxcalc\nexit\ntotal: procedure\n  return arg(1)\n";
    let files = [("run.rexx", rexx), ("TAXCALC.pli", PLI)];
    assert_eq!(outline("run.rexx", rexx), ["module run 1-6", "function run.total 5-6"]);
    assert_eq!(references_of(&files, "run.rexx"), ["2 call run.rexx#run.total [run]", "3 call TAXCALC.pli#TAXCALC [run]"]);
    let dbd = "         DBD   NAME=PAYDB,ACCESS=HDAM\n         SEGM  NAME=EMPSEG,BYTES=80\n         FIELD NAME=(EMPNO,SEQ,U),BYTES=5\n         END\n";
    assert_eq!(references_of(&[("PAYDB.dbd", "         DBD   NAME=PAYDB\n         LCHILD NAME=(X),DBDNAME=PAYDB\n")], "PAYDB.dbd"), [] as [&str; 0]);
    let psb = "         PCB   TYPE=DB,DBDNAME=PAYDB,PROCOPT=G\n         SENSEG NAME=EMPSEG,PARENT=0\n         PSBGEN LANG=COBOL,PSBNAME=PAYPSB\n";
    let files = [("PAYDB.dbd", dbd), ("PAYPSB.psb", psb)];
    assert_eq!(outline("PAYDB.dbd", dbd), ["module PAYDB 1-4", "struct PAYDB.EMPSEG 2-4"]);
    assert_eq!(references_of(&files, "PAYPSB.psb"), ["1 import PAYDB.dbd"]);
    let easy = "FILE PAYFILE FB(80 0)\n  EMPNO 1 5 N\nJOB INPUT PAYFILE NAME PAYJOB\n  PERFORM TOTALS\n  PRINT PAYRPT\nTOTALS. PROC\n  CALL TAXCALC\nEND-PROC\nREPORT PAYRPT\n  LINE EMPNO\n";
    let files = [("PAY.ezt", easy), ("TAXCALC.pli", PLI)];
    assert_eq!(outline("PAY.ezt", easy), [
        "module PAY 1-10", "struct PAY.PAYFILE 1-2", "section PAY.PAYJOB 3-5", "function PAY.TOTALS 6-8", "section PAY.PAYRPT 9-10",
    ]);
    assert_eq!(references_of(&files, "PAY.ezt"), [
        "4 call PAY.ezt#PAY.TOTALS [PAY.PAYJOB]", "5 call PAY.ezt#PAY.PAYRPT [PAY.PAYJOB]", "7 call TAXCALC.pli#TAXCALC [PAY.TOTALS]",
    ]);
}

#[test]
fn reads_abap_plsql_powerbuilder_basic_and_foxpro() {
    let abap = "REPORT zpay.\nINCLUDE zpay_top.\n* PERFORM ghost.\nSTART-OF-SELECTION.\n  PERFORM show. \" PERFORM ghost.\n  CALL FUNCTION 'Z_TAX'.\nFORM show.\n  zcl_pay=>run( ).\nENDFORM.\n";
    let class = "CLASS zcl_pay DEFINITION PUBLIC.\n  PUBLIC SECTION.\n    CLASS-METHODS run.\nENDCLASS.\nCLASS zcl_pay IMPLEMENTATION.\n  METHOD run.\n  ENDMETHOD.\nENDCLASS.\n";
    let files = [("zpay.abap", abap), ("zpay_top.abap", "DATA x TYPE i.\n"), ("zcl_pay.abap", class), ("z_tax.abap", "FUNCTION z_tax.\nENDFUNCTION.\n")];
    assert_eq!(outline("zpay.abap", abap), ["module zpay 1-9", "function zpay.show 7-9"]);
    assert_eq!(outline("zcl_pay.abap", class), ["class zcl_pay 1-4", "class zcl_pay 5-8", "method zcl_pay.run 6-7"]);
    assert_eq!(references_of(&files, "zpay.abap"), [
        "2 include zpay_top.abap", "5 call zpay.abap#zpay.show [zpay]", "6 call z_tax.abap#z_tax [zpay]",
        "8 call zcl_pay.abap#zcl_pay [zpay.show]", "8 call zcl_pay.abap#zcl_pay.run [zpay.show]",
    ]);
    let spec = "CREATE OR REPLACE PACKAGE pay AS\n  PROCEDURE run(p_id NUMBER);\nEND pay;\n/\n";
    let body = "CREATE OR REPLACE PACKAGE BODY pay AS\n  FUNCTION net(g NUMBER) RETURN NUMBER IS\n  BEGIN\n    RETURN g; -- ghost(1)\n  END net;\n  PROCEDURE run(p_id NUMBER) IS\n  BEGIN\n    IF net(1) > 0 THEN\n      NULL;\n    END IF;\n  END run;\nEND pay;\n/\n";
    let files = [("pay.pks", spec), ("pay.pkb", body), ("start.prc", "CREATE PROCEDURE go IS\nBEGIN\n  pay.run(1);\nEND go;\n")];
    assert_eq!(outline("pay.pkb", body), ["module pay 1-12", "function pay.net 2-5", "function pay.run 6-11"]);
    assert_eq!(references_of(&files, "pay.pkb"), ["8 call pay.pkb#pay.net [pay.run]"]);
    assert_eq!(references_of(&files, "start.prc"), ["3 call pay.pkb#pay.run [go]"]);
    let power = "forward\nglobal type w_pay from window\nend type\nend forward\nglobal type w_pay from window\nend type\nforward prototypes\npublic function integer of_net (integer a)\nend prototypes\npublic function integer of_net (integer a);return a\nend function\nevent open;of_net(1)\nend event\n";
    assert_eq!(outline("w_pay.srw", power), ["class w_pay 5-13", "method w_pay.of_net 10-11", "method w_pay.open 12-13"]);
    assert_eq!(references_of(&[("w_pay.srw", power)], "w_pay.srw"), ["12 call w_pay.srw#w_pay.of_net [w_pay.open]"]);
    let basic = "Attribute VB_Name = \"Pay\"\nPublic Sub Main()\n  ShowNet 3 ' Ghost 1\nEnd Sub\nPrivate Sub ShowNet(ByVal n As Integer)\nEnd Sub\n";
    assert_eq!(outline("Pay.bas", basic), ["module Pay 1-6", "function Pay.Main 2-4", "function Pay.ShowNet 5-6"]);
    assert_eq!(references_of(&[("Pay.bas", basic)], "Pay.bas"), ["3 call Pay.bas#Pay.ShowNet [Pay.Main]"]);
    let fox = "* DO ghost\nSET PROCEDURE TO tools.prg\nDO shownet WITH 1\nPROCEDURE shownet\n  RETURN roundup(1)\nENDPROC\n";
    let files = [("pay.prg", fox), ("tools.prg", "FUNCTION roundup(x)\nRETURN x\n")];
    assert_eq!(references_of(&files, "pay.prg"), [
        "2 import tools.prg", "3 call pay.prg#pay.shownet [pay]", "5 call tools.prg#tools.roundup [pay.shownet]",
    ]);
}

#[test]
fn chooses_the_language_of_a_shared_extension_from_the_content() {
    let grammar = |path: &str, content: &str| super::super::grammar_of(path, content).unwrap();
    assert_eq!(grammar("a.bas", "10 PRINT \"HI\"\n"), "gwbasic");
    assert_eq!(grammar("a.bas", "Sub Main()\nEnd Sub\n"), "vb6");
    assert_eq!(grammar("a.cls", "VERSION 1.0 CLASS\nBEGIN\nEND\n"), "vb6");
    assert_eq!(grammar("a.cls", "CLASS a.b INHERITS c:\nEND CLASS.\n"), "progress-abl");
    assert_eq!(grammar("a.cls", "Class Demo.Person Extends %Persistent\n{\n}\n"), "objectscript.objectscript_udl");
    assert_eq!(grammar("a.asm", "PAYIO    CSECT\n"), "hlasm");
    assert_eq!(grammar("a.asm", "section .text\nmov eax, 1\n"), rules().grammar_for("a.asm").unwrap());
    assert_eq!(grammar("a.cls", "interface a.b:\nend interface.\n"), "progress-abl");
    assert_eq!(grammar("a.asm", "WAIT     START 0\n"), "hlasm");
    assert_eq!(grammar("a.prc", "//A PROC\n"), "jcl");
    assert_eq!(grammar("a.prc", "CREATE PROCEDURE a IS\n"), "plsql");
}

#[test]
fn names_a_program_without_the_second_extension_of_its_file() {
    let files = [
        ("DEPTS.PGM.RPGLE", "**FREE\n/copy 'emp.rpgleinc'\nreturn;\n"), ("emp.rpgleinc", "**FREE\n"),
        ("run.clle", "PGM\nCALL PGM(DEPTS)\nENDPGM\n"),
        ("zrun.prog.abap", "REPORT zrun.\nINCLUDE zrun_top.\n"), ("zrun_top.prog.abap", "DATA: BEGIN OF x,\n  method TYPE string,\n  program TYPE string.\n"),
        ("zif_a.intf.abap", "INTERFACE zif_a\n  PUBLIC.\nENDINTERFACE.\n"),
    ];
    assert_eq!(references_of(&files, "run.clle"), ["2 call DEPTS.PGM.RPGLE#DEPTS [run]"]);
    assert_eq!(references_of(&files, "DEPTS.PGM.RPGLE"), ["2 include emp.rpgleinc"]);
    assert_eq!(references_of(&files, "zrun.prog.abap"), ["2 include zrun_top.prog.abap"]);
    assert_eq!(outline(files[4].0, files[4].1), [] as [&str; 0]);
    assert_eq!(outline(files[5].0, files[5].1), ["interface zif_a 1-3"]);
}

/// Every extension of the table reaches its language, and odd input never panics or leaves a range out of the file.
#[test]
fn stays_within_the_file_on_any_input() {
    for id in languages::IDS {
        assert!(rules().extensions.values().any(|grammar| grammar == id), "{id} has no extension");
        for content in ["", "\n\n", "é", "//", "      é*", "'\"/*{", COBOL, PLI, JCL] {
            let lines = content.lines().count().max(1);
            for symbol in read(id, "dir/É.x", content).unwrap().0 {
                assert!(symbol.range.start >= 1 && symbol.range.start <= symbol.range.end && symbol.range.end <= lines, "{id}: {symbol:?}");
            }
        }
    }
}

/// Names `path` looks up without an answer.
fn unknown_of(files: &[(&str, &str)], path: &str) -> Vec<String> {
    analysed(files).into_iter().find(|file| file.path == path).unwrap().unknown
}

/// `line target confidence` of each call and inclusion of `path`.
fn confidences(files: &[(&str, &str)], path: &str) -> Vec<String> {
    analysed(files).into_iter().find(|file| file.path == path).unwrap().references.iter()
        .map(|reference| format!("{} {} {}", reference.line, reference.to[0], reference.confidence))
        .collect()
}

const NONE: [&str; 0] = [];

fn cobol(name: &str, body: &str) -> String {
    format!("       IDENTIFICATION DIVISION.\n       PROGRAM-ID. {name}.\n       PROCEDURE DIVISION.\n       A-START.\n{body}           GOBACK.\n")
}

#[test]
fn only_a_program_answers_a_program_call() {
    let payroll = cobol("PAYROLL", "");
    let menu = cobol("MENU", "           CALL 'PAYROLL'.\n");
    let files = [
        ("cbl/PAYROLL.cbl", payroll.as_str()), ("cbl/MENU.cbl", menu.as_str()),
        ("jcl/PAYROLL.jcl", "//PAYROLL  JOB (A)\n//PAYROLL  EXEC PGM=PAYROLL\n//S2       EXEC PGM=PAYROLL\n//S3       EXEC PAYROLL\n"),
        ("proc/PAYROLL.prc", "//PAYROLL  PROC\n//S1       EXEC PGM=SORT\n"),
        ("bms/PAYROLL.bms", "PAYROLL  DFHMSD TYPE=MAP\n"),
        ("dbd/PAYROLL.dbd", "         DBD   NAME=PAYROLL\n"),
        ("web/sort.js", "export function sort() {}\nexport function PAYROLL() {}\n"),
    ];
    assert_eq!(confidences(&files, "cbl/MENU.cbl"), ["5 cbl/PAYROLL.cbl#PAYROLL import"]);
    assert_eq!(references_of(&files, "jcl/PAYROLL.jcl"), [
        "2 call cbl/PAYROLL.cbl#PAYROLL [PAYROLL.PAYROLL]", "3 call cbl/PAYROLL.cbl#PAYROLL [PAYROLL.S2]",
        "4 call proc/PAYROLL.prc#PAYROLL [PAYROLL.S3]",
    ]);
    assert_eq!(references_of(&files, "proc/PAYROLL.prc"), NONE);
    assert_eq!(unknown_of(&files, "proc/PAYROLL.prc"), ["SORT"]);
    // A paragraph or a data item does not answer a program call.
    let tax = cobol("TAX", "");
    let own = cobol("MENU", "           CALL 'TAX'.\n       TAX.\n");
    assert_eq!(references_of(&[("MENU.cbl", &own), ("TAX.cbl", &tax)], "MENU.cbl"), ["5 call TAX.cbl#TAX [MENU.A-START]"]);
    assert_eq!(references_of(&[("MENU.cbl", &own)], "MENU.cbl"), NONE);
}

#[test]
fn shows_each_program_of_an_ambiguous_name() {
    let (pay, menu) = (cobol("PAY", ""), cobol("MENU", "           CALL 'PAY'.\n"));
    let files = [("prod/PAY.cbl", pay.as_str()), ("test/PAY.cbl", pay.as_str()), ("prod/MENU.cbl", menu.as_str())];
    assert_eq!(confidences(&files, "prod/MENU.cbl"), ["5 prod/PAY.cbl#PAY name", "5 test/PAY.cbl#PAY name"]);
    let files = [
        ("liba/qclsrc/TAX.clle", "PGM\nENDPGM\n"), ("libb/qclsrc/TAX.clle", "PGM\nENDPGM\n"),
        ("run.clle", "PGM\nCALL PGM(LIBB/TAX)\nCALL PGM(*LIBL/TAX)\nENDPGM\n"),
        ("a/tax.p", "MESSAGE 1.\n"), ("b/tax.p", "MESSAGE 1.\n"), ("pay.p", "RUN a/tax.p.\n"), ("day.p", "RUN c/tax.p.\n"),
    ];
    assert_eq!(confidences(&files, "run.clle"), [
        "2 libb/qclsrc/TAX.clle#TAX import", "3 liba/qclsrc/TAX.clle#TAX name",
    ]);
    assert_eq!(confidences(&files, "pay.p"), ["1 a/tax.p#tax import"]);
    assert_eq!(confidences(&files, "day.p"), ["1 a/tax.p#tax name", "1 b/tax.p#tax name"]);
}

#[test]
fn leaves_a_name_that_too_many_files_share() {
    let (pay, menu) = (cobol("PAY", ""), cobol("MENU", "           CALL 'PAY'.\n           COPY REC.\n"));
    let copies = |count: usize| {
        let mut files = vec![("MENU.cbl".to_owned(), menu.clone()), ("c/pay.c".to_owned(), "int PAY() { return 0; }\n".to_owned())];
        for index in 0..count {
            files.push((format!("l{index}/PAY.cbl"), pay.clone()));
            files.push((format!("l{index}/REC.cpy"), "       01 REC.\n".to_owned()));
        }
        files
    };
    let read = |files: &[(String, String)]| {
        let files: Vec<_> = files.iter().map(|(path, content)| (path.as_str(), content.as_str())).collect();
        (references_of(&files, "MENU.cbl").len(), unknown_of(&files, "MENU.cbl"))
    };
    assert_eq!(read(&copies(8)), (16, vec![]));
    assert_eq!(read(&copies(9)), (0, vec!["PAY".to_owned(), "REC".to_owned()]));
}

#[test]
fn prefers_the_program_to_what_the_same_file_or_member_holds() {
    let files = [
        ("nat/SUBX.nsn", "DEFINE SUBROUTINE SUBX\nEND-SUBROUTINE\nEND\n"), ("nat/EMPL.nsp", "CALLNAT 'SUBX'\nFETCH 'MENU'\nEND\n"),
        ("nat/MENU.nsp", "FETCH 'EMPL'\nEND\n"), ("nat/EMPL.nsd", "DB: 1 FILE: 2 - EMPL\n"), ("nat/EMPL.nsm", "END\n"),
        ("rpg/ADDUP.rpgle", "**FREE\ndcl-proc ADDUP export;\nend-proc;\n"), ("rpg/RUN.clle", "PGM\nCALL ADDUP\nENDPGM\n"),
        ("rpg/EMPDET.rpgle", "**FREE\nreturn;\n"), ("rpg/EMPDET.rpgleinc", "**FREE\n"), ("rpg/SHOW.clle", "PGM\nCALL EMPDET\nENDPGM\n"),
        ("abl/tax.p", "PROCEDURE tax:\nEND PROCEDURE.\n"), ("abl/pay.p", "RUN tax.p.\n"), ("abl/pay.i", "\n"), ("abl/day.p", "RUN pay.p.\n"),
        ("fox/tot.prg", "FUNCTION tot\nRETURN 1\n"), ("fox/pay.prg", "DO tot\n"),
    ];
    for (path, expected) in [
        ("nat/EMPL.nsp", vec!["1 nat/SUBX.nsn#SUBX import", "2 nat/MENU.nsp#MENU import"]),
        ("nat/MENU.nsp", vec!["1 nat/EMPL.nsp#EMPL import"]),
        ("rpg/RUN.clle", vec!["2 rpg/ADDUP.rpgle#ADDUP import"]),
        ("rpg/SHOW.clle", vec!["2 rpg/EMPDET.rpgle#EMPDET import"]),
        ("abl/pay.p", vec!["1 abl/tax.p#tax import"]),
        ("abl/day.p", vec!["1 abl/pay.p#pay import"]),
        ("fox/pay.prg", vec!["1 fox/tot.prg#tot import"]),
    ] {
        assert_eq!(confidences(&files, path), expected, "{path}");
    }
}

#[test]
fn leaves_the_functions_of_other_languages_to_themselves() {
    let menu = cobol("MENU", "           CALL 'init'.\n           CALL 'hash'.\n");
    let files = [
        ("MENU.cbl", menu.as_str()), ("app.py", "def init():\n    pass\n"), ("lib.c", "int hash(void) { return 1; }\nstatic int init(void) { return 1; }\n"),
        ("RUN.jcl", "//RUN JOB\n//S1 EXEC PGM=HASH\n"),
    ];
    assert_eq!(confidences(&files, "MENU.cbl"), ["6 lib.c#hash import"]);
    assert_eq!(unknown_of(&files, "MENU.cbl"), ["init"]);
    assert_eq!(references_of(&files, "RUN.jcl"), NONE);
}

#[test]
fn keeps_the_qualifier_of_a_call() {
    let package = |name: &str, body: &str| {
        format!("CREATE PACKAGE BODY {name} AS\n  PROCEDURE run(p NUMBER) IS\n  BEGIN\n    {body}\n  END run;\nEND {name};\n")
    };
    let (pay, tax, other) = (package("pay", "NULL;"), package("tax", "pay.run(1);"), package("other", "missing.run(1);"));
    let files = [("pay.pkb", pay.as_str()), ("tax.pkb", tax.as_str()), ("other.pkb", other.as_str())];
    assert_eq!(confidences(&files, "tax.pkb"), ["4 pay.pkb#pay.run import"]);
    assert_eq!(confidences(&files, "other.pkb"), NONE);
    assert_eq!(unknown_of(&files, "other.pkb"), ["run"]);
    let class = |name: &str, body: &str| format!("CLASS {name} IMPLEMENTATION.\n  METHOD run.\n{body}  ENDMETHOD.\nENDCLASS.\n");
    let a = class("zcl_a", "");
    let b = class("zcl_b", "    DATA lo_a TYPE REF TO zcl_a.\n    lo_a->run( ).\n    me->run( ).\n    lo_x->run( ).\n");
    let files = [("zcl_a.abap", a.as_str()), ("zcl_b.abap", b.as_str())];
    assert_eq!(confidences(&files, "zcl_b.abap"), [
        "4 zcl_a.abap#zcl_a.run import", "5 zcl_b.abap#zcl_b.run local",
    ]);
    let files = [("zcl_a.abap", a.as_str()), ("zc.abap", "FORM f.\n  lo_x->run( ).\nENDFORM.\n")];
    assert_eq!(confidences(&files, "zc.abap"), ["2 zcl_a.abap#zcl_a.run name"]);
    let files = [
        ("zrun.abap", "REPORT zrun.\nPERFORM do_it IN PROGRAM zother.\nPERFORM do_it(zother).\nPERFORM do_it.\nFORM do_it.\nENDFORM.\n"),
        ("zother.abap", "REPORT zother.\nFORM do_it.\nENDFORM.\n"),
    ];
    assert_eq!(confidences(&files, "zrun.abap"), ["2 zother.abap#zother.do_it import", "4 zrun.abap#zrun.do_it local"]);
    let order = "CLASS app.Order:\n  METHOD PUBLIC VOID Save():\n    DEFINE VARIABLE oA AS app.Line NO-UNDO.\n    oA:Save().\n  END METHOD.\nEND CLASS.\n";
    let line = "CLASS app.Line:\n  METHOD PUBLIC VOID Save():\n  END METHOD.\nEND CLASS.\n";
    let run = "RUN doit IN hProc.\n";
    let files = [("app/Order.cls", order), ("app/Line.cls", line), ("run.p", run), ("lib.p", "PROCEDURE doit:\nEND PROCEDURE.\n")];
    assert_eq!(confidences(&files, "app/Order.cls"), ["4 app/Line.cls#Line.app.Line.Save import"]);
    assert_eq!(confidences(&files, "run.p"), ["1 lib.p#lib.doit name"]);
}

#[test]
fn prefers_the_scope_of_the_caller() {
    let nested = "\
000100 IDENTIFICATION DIVISION.
       PROGRAM-ID. MAIN.
       PROCEDURE DIVISION.
       S1 SECTION.
       A-START.
           PERFORM 1000-READ.
           CALL 'NESTED'.
       X-EXIT.
           EXIT.
       S2 SECTION.
       B-START.
           GO TO X-EXIT.
       X-EXIT.
           EXIT.
       1000-READ.
           EXIT.
       IDENTIFICATION DIVISION.
       PROGRAM-ID. NESTED.
       PROCEDURE DIVISION.
       N-START.
           PERFORM 1000-READ.
           PERFORM B-START.
       1000-READ.
           EXIT.
       END PROGRAM NESTED.
       END PROGRAM MAIN.
";
    assert_eq!(references_of(&[("MAIN.cbl", nested)], "MAIN.cbl"), [
        "6 call MAIN.cbl#MAIN.S2.1000-READ [MAIN.S1.A-START]", "7 call MAIN.cbl#NESTED [MAIN.S1.A-START]",
        "12 call MAIN.cbl#MAIN.S2.X-EXIT [MAIN.S2.B-START]", "21 call MAIN.cbl#NESTED.1000-READ [NESTED.N-START]",
    ]);
}

#[test]
fn copies_the_member_the_source_names() {
    let copies = |body: &str| format!("       PROGRAM-ID. M.\n       DATA DIVISION.\n       WORKING-STORAGE SECTION.\n{body}");
    let member = "       01  EMP-REC.\n";
    let (of, plain) = (copies("           COPY EMPREC OF LIBB.\n"), copies("           COPY EMPREC.\n"));
    let files = [("liba/EMPREC.cpy", member), ("libb/EMPREC.cpy", member), ("cbl/M.cbl", of.as_str()), ("cbl/N.cbl", plain.as_str())];
    assert_eq!(confidences(&files, "cbl/M.cbl"), ["4 libb/EMPREC.cpy explicit"]);
    assert_eq!(references_of(&files, "cbl/N.cbl"), ["4 include? liba/EMPREC.cpy", "4 include? libb/EMPREC.cpy"]);
    let (pay, menu) = (copies("           COPY PAY.\n").replace("ID. M", "ID. PAY"), copies("           COPY PAY.\n"));
    let files = [("cbl/PAY.cbl", pay.as_str()), ("cbl/M.cbl", menu.as_str()), ("copy/PAY.cpy", member)];
    assert_eq!(confidences(&files, "cbl/M.cbl"), ["4 copy/PAY.cpy explicit"]);
    assert_eq!(confidences(&files, "cbl/PAY.cbl"), ["4 copy/PAY.cpy explicit"]);
    // A program is never copied.
    let files = [("x/PAY.cbl", pay.as_str()), ("cbl/M.cbl", menu.as_str())];
    assert_eq!(references_of(&files, "cbl/M.cbl"), ["4 include? cbl/PAY.cpy"]);
    assert_eq!(unknown_of(&files, "cbl/M.cbl"), ["PAY"]);
    let files = [
        ("liba/qrpglesrc/PR.rpgle", "**FREE\n"), ("libb/qrpglesrc/PR.rpgle", "**FREE\n"),
        ("run.rpgle", "**FREE\n/copy LIBB/QRPGLESRC,PR\n"), ("a/util.i", "\n"), ("b/util.i", "\n"), ("run.p", "{b/util.i}\n"),
        ("inca/TAB.cpy", "\n"), ("incb/TAB.cpy", "\n"), ("T.pli", " T: PROC;\n %INCLUDE INCB(TAB), INCA(TAB);\n END T;\n"),
    ];
    assert_eq!(confidences(&files, "run.rpgle"), ["2 libb/qrpglesrc/PR.rpgle explicit"]);
    assert_eq!(confidences(&files, "run.p"), ["1 b/util.i explicit"]);
    assert_eq!(confidences(&files, "T.pli"), ["2 inca/TAB.cpy explicit", "2 incb/TAB.cpy explicit"]);
}

#[test]
fn finds_the_paragraphs_of_a_copied_member() {
    let menu = cobol("MENU", "           PERFORM B-SHARED.\n           COPY SHARED.\n");
    let files = [("cbl/MENU.cbl", menu.as_str()), ("copy/SHARED.cpy", "       B-SHARED.\n           EXIT.\n")];
    assert_eq!(confidences(&files, "cbl/MENU.cbl"), ["5 copy/SHARED.cpy#B-SHARED import", "6 copy/SHARED.cpy explicit"]);
}

#[test]
fn knows_programs_procedures_and_paragraphs_by_all_their_names() {
    let next = "       IDENTIFICATION DIVISION.\n       PROGRAM-ID.\n           PAY.\n       PROCEDURE DIVISION.\n       A-START.\n           PERFORM END-OF-JOB.\n           PERFORM\n             B-LATE.\n       END-OF-JOB.\n           IF X\n             DISPLAY 'A'\n           END-IF.\n       B-LATE\n           .\n           GOBACK.\n";
    assert_eq!(outline("PAY.cbl", next), [
        "module PAY 2-15", "function PAY.A-START 5-8", "function PAY.END-OF-JOB 9-12", "function PAY.B-LATE 13-15",
    ]);
    assert_eq!(references_of(&[("PAY.cbl", next)], "PAY.cbl"), [
        "6 call PAY.cbl#PAY.END-OF-JOB [PAY.A-START]", "7 call PAY.cbl#PAY.B-LATE [PAY.A-START]",
    ]);
    let files = [
        ("proc/BUILDBAT.prc", "//BLDBAT   PROC\n//S1       EXEC PGM=X\n"), ("proc/REPROC.prc", "//REPROC   PROC\n//S1 EXEC PGM=X\n"),
        ("proc/TRANREPT.prc", "//REPROC   PROC\n//S1 EXEC PROC=REPROC\n"), ("proc/STEPS.prc", "//S1 EXEC PGM=X\n"),
        ("run.jcl", "//RUN JOB\n//S1 EXEC BUILDBAT\n//S2 EXEC PROC=REPROC\n//S3 EXEC BLDBAT\n//S4 EXEC STEPS\n"),
    ];
    assert_eq!(confidences(&files, "run.jcl"), [
        "2 proc/BUILDBAT.prc#BLDBAT import", "3 proc/REPROC.prc#REPROC import", "4 proc/BUILDBAT.prc#BLDBAT name",
        "5 proc/STEPS.prc#STEPS import",
    ]);
    assert_eq!(confidences(&files, "proc/TRANREPT.prc"), ["2 proc/REPROC.prc#REPROC import"]);
}

#[test]
fn reads_no_call_in_a_text() {
    let files = [
        ("PAYROLL.cbl", COBOL), ("SUBN.nsn", "END\n"), ("SUPPORT.clle", "PGM\nENDPGM\n"),
        ("A.cbl", "       PROGRAM-ID. A.\n       PROCEDURE DIVISION.\n       A-START.\n           DISPLAY \"CALL 'PAYROLL' FAILED\".\n           DISPLAY 'PLEASE CALL \"PAYROLL\" NOW'.\n           DISPLAY 'THEN PERFORM A-START AGAIN'.\n           DISPLAY 'COPY PAYROLL'.\n"),
        ("B.pli", " B: PROC;\n PUT LIST('CALL PAYROLL');\n END B;\n"),
        ("C.clle", "PGM\nSNDPGMMSG MSG('Please call SUPPORT now')\nENDPGM\n"),
        ("D.rexx", "say 'call payroll'\ncall on error\ncall time 'R'\nsay right('A', 3)\n"),
        ("time.rexx", "return 1\n"), ("error.rexx", "return 1\n"), ("right.rexx", "return 1\n"), ("on.rexx", "return 1\n"),
        ("E.nsp", "WRITE 'CALLNAT \"SUBN\"'\nEND\n"),
        ("F.jcl", "//F JOB\n//S1 EXEC PGM=DFHCSDUP,PARM='A,PGM=PAYROLL'\n//SYSIN DD *\n  DEFINE PROGRAM(PAYROLL) GROUP(G)\n  RUN PLAN(P) -\n   PROGRAM(PAYROLL)\n/*\n"),
    ];
    for path in ["A.cbl", "B.pli", "C.clle", "D.rexx", "E.nsp"] {
        assert_eq!(references_of(&files, path), NONE, "{path}");
    }
    assert_eq!(unknown_of(&files, "D.rexx"), NONE);
    assert_eq!(references_of(&files, "F.jcl"), ["5 call PAYROLL.cbl#PAYROLL [F.S1]"]);
}

#[test]
fn reads_the_layouts_seen_in_real_sources() {
    let free_word = "      * This source is free software.\n       IDENTIFICATION DIVISION.\n       PROGRAM-ID. PAY.\n      *    CALL 'GHOST'\n       PROCEDURE DIVISION.\n       A-START.\n           GOBACK.\n";
    assert_eq!(outline("PAY.cbl", free_word), ["module PAY 3-7", "function PAY.A-START 6-7"]);
    let tabs = "\tIDENTIFICATION DIVISION.\n\tPROGRAM-ID. PAY.\n\tPROCEDURE DIVISION.\n\tA-START.\n\t\tPERFORM B-END.\n\tB-END.\n\t\tGOBACK.\n";
    assert_eq!(outline("PAY.cbl", tabs), ["module PAY 2-7", "function PAY.A-START 4-5", "function PAY.B-END 6-7"]);
    let indented = "    identification division.\n    program-id. pay.\n    procedure division.\n    a-start.\n        goback.\n";
    assert_eq!(outline("pay.cob", indented), ["module pay 2-5", "function pay.a-start 4-5"]);
    let dds = "     A*         R OLDREC                    PFILE(OLDPF)\n     A          R NEWREC                    JFILE(CUSTPF LIBA/ORDPF)\n";
    assert_eq!(outline("J.lf", dds), ["struct NEWREC 2-2"]);
    assert_eq!(references_of(&[("J.lf", dds), ("OLDPF.pf", ""), ("CUSTPF.pf", ""), ("ORDPF.pf", "")], "J.lf"), [
        "2 import CUSTPF.pf", "2 import ORDPF.pf",
    ]);
    let split = cobol("M", "           CALL\n             'Q' USING X.\n");
    let q = cobol("Q", "");
    assert_eq!(references_of(&[("M.cbl", &split), ("Q.cbl", &q)], "M.cbl"), ["5 call Q.cbl#Q [M.A-START]"]);
    let cl = "PGM\nCALL +\n  PGM(Q) PARM(&A)\nTFRCTL PGM(R)\nENDPGM\n";
    assert_eq!(references_of(&[("M.clle", cl), ("Q.cbl", &q), ("R.clle", "PGM\nENDPGM\n")], "M.clle"), [
        "2 call Q.cbl#Q [M]", "4 call R.clle#R [M]",
    ]);
    let abap = "REPORT zrun.\nINCLUDE: ztop,\n  zf01.\nPERFORM: a, b.\nFORM a.\nENDFORM.\nFORM b.\nENDFORM.\n";
    assert_eq!(references_of(&[("zrun.abap", abap), ("ztop.abap", ""), ("zf01.abap", "")], "zrun.abap"), [
        "2 include ztop.abap", "3 include zf01.abap", "4 call zrun.abap#zrun.a [zrun]", "4 call zrun.abap#zrun.b [zrun]",
    ]);
    let job = "//OUTER JOB\n//S1 EXEC PGM=IEBGENER\n//SYSUT1 DD DATA,DLM=ZZ\n//INNER JOB\n//S2 EXEC PGM=X\nZZ\n//S3 EXEC PGM=Y\n";
    assert_eq!(outline("OUTER.jcl", job), ["module OUTER 1-7", "section OUTER.S1 2-6", "section OUTER.S3 7-7"]);
    let prototype = "**FREE\ndcl-pr Employees ExtPgm;\nend-pr;\nEmployees();\n";
    assert_eq!(confidences(&[("M.rpgle", prototype), ("Employees.rpgle", "**FREE\n")], "M.rpgle"), ["2 Employees.rpgle#Employees import"]);
}

#[test]
fn keeps_the_range_of_a_procedure_around_its_nested_ones() {
    let pli = " M: PROC OPTIONS(MAIN);\n A: PROC;\n  DO I = 1 TO 3;\n  END;\n  B:\n   PROC;\n   CALL X;\n  END;\n  CALL Y;\n END A;\n CALL Z;\n END M;\n";
    assert_eq!(outline("M.pli", pli), ["module M 1-12", "function M.A 2-10", "function M.A.B 5-8"]);
    let (x, y, z) = (cobol("X", ""), cobol("Y", ""), cobol("Z", ""));
    assert_eq!(references_of(&[("M.pli", pli), ("X.cbl", &x), ("Y.cbl", &y), ("Z.cbl", &z)], "M.pli"), [
        "7 call X.cbl#X [M.A.B]", "9 call Y.cbl#Y [M.A]", "11 call Z.cbl#Z [M]",
    ]);
    let plsql = "\
CREATE PACKAGE BODY pay AS
  PROCEDURE fwd(p NUMBER);
  PROCEDURE run IS
    CURSOR c IS SELECT CASE WHEN a = 1 THEN 1 END x FROM t;
    PROCEDURE inner1 IS BEGIN NULL; END inner1;
    FUNCTION inner2 RETURN NUMBER IS
    BEGIN
      IF 1 = 1 THEN NULL; END IF;
      RETURN net(1);
    END;
  BEGIN
    LOOP EXIT; END LOOP;
    inner1;
  END run;
  FUNCTION net(g NUMBER) RETURN NUMBER IS
  BEGIN
    RETURN fwd(net(g));
  END;
  PROCEDURE fwd(p NUMBER) IS
  BEGIN
    NULL;
  END fwd;
END pay;
";
    assert_eq!(outline("pay.pkb", plsql), [
        "module pay 1-23", "function pay.fwd 2-2", "function pay.run 3-14", "function pay.run.inner1 5-5",
        "function pay.run.inner2 6-10", "function pay.net 15-18", "function pay.fwd 19-22",
    ]);
    assert_eq!(references_of(&[("pay.pkb", plsql)], "pay.pkb"), [
        "9 call pay.pkb#pay.net [pay.run.inner2]", "13 call pay.pkb#pay.run.inner1 [pay.run]",
        "17 call pay.pkb#pay.fwd [pay.net]", "17 call pay.pkb#pay.net [pay.net]",
    ]);
}

#[test]
fn keeps_every_call_of_a_large_file() {
    let performs: String = (0..5100).map(|line| format!("           PERFORM P-{line}.\n")).collect();
    let paragraphs: String = (0..5100).map(|line| format!("       P-{line}.\n           EXIT.\n")).collect();
    let large = cobol("BIG", &format!("{performs}           CALL 'TAX16'.\n")) + &paragraphs;
    let tax = cobol("TAX16", "");
    let references = references_of(&[("BIG.cbl", &large), ("TAX16.cbl", &tax)], "BIG.cbl");
    assert_eq!(references.len(), 5101);
    assert!(references.contains(&"5105 call TAX16.cbl#TAX16 [BIG.A-START]".to_owned()));
}

/// Nothing looked up is lost: a name is in a reference or among the unknown ones.
#[test]
fn joins_only_the_lines_of_one_cobol_statement() {
    let menu = cobol("MENU", "           PERFORM\n              UNTIL WS-END = 1\n              PERFORM\n                IF WS-A = 1\n                 CONTINUE\n                END-IF\n              END-PERFORM\n           END-PERFORM\n           PERFORM LAST-PARA\n           PERFORM\n             LAST-PARA THRU\n             LAST-EXIT\n           MOVE 1 TO WS-CALL\n       LAST-PARA.\n           CALL 'X' END-CALL\n       LAST-EXIT.\n           EXIT.\n");
    let files = [("MENU.cbl", menu.as_str())];
    assert_eq!(references_of(&files, "MENU.cbl"), [
        "13 call MENU.cbl#MENU.LAST-PARA [MENU.A-START]", "15 call MENU.cbl#MENU.LAST-EXIT [MENU.A-START]",
    ]);
    assert_eq!(unknown_of(&files, "MENU.cbl"), ["X"]);
}

#[test]
fn lists_the_names_no_file_answers() {
    let menu = cobol("MENU", "           CALL 'PAYROLL'.\n           CALL 'MENU'.\n           COPY 'lib/EMPREC.cpy'.\n           EXEC CICS LINK PROGRAM('PAYROLL') END-EXEC.\n");
    assert_eq!(references_of(&[("MENU.cbl", &menu)], "MENU.cbl"), ["7 include? lib/EMPREC.cpy"]);
    assert_eq!(unknown_of(&[("MENU.cbl", &menu)], "MENU.cbl"), ["EMPREC", "MENU", "PAYROLL"]);
    assert_eq!(unknown_of(&[("RUN.jcl", "//RUN JOB\n//S1 EXEC PGM=IEFBR14\n//S2 EXEC NIGHTLY\n// INCLUDE MEMBER=LIBS\n")], "RUN.jcl"), [
        "IEFBR14", "LIBS", "NIGHTLY",
    ]);
}
